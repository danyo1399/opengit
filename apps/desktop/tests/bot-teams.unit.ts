/**
 * Unit tests for flat, event-sourced Bot Teams (#166 / #223):
 * - flat membership and server-side `create_bot` guard
 * - v23 -> v24 -> v33 migration flattening nested sub-bot trees + seeding without chat backfill
 * - mention resolution, ambiguity with candidate bot IDs, unknown/self/fan-out rejection, rename fallback
 * - append-only team event ordering and live `bots:team` broadcasts
 * - symmetric same-team messaging vs cross-team peer messaging + communication guards
 * - durable high-water mark cursor initialization, atomic monotonic advancement, bounded pagination, no skipping
 * - catch-up across restart/compaction/idle disposal and sender cursor invariance
 * - root cascade deletion vs sub-bot deletion retaining team history
 * - top-level-only Bots list filtering and `read_team` tool catalog registration
 */
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  buildBotListViewModel,
  defaultBotBuiltinGroupCollapseState,
  formatTeamEventSummary,
  projectTeamMessageText,
  resolveTeamMentionFromText,
  resolveExplicitTeamMention,
  selectTeamRosterParticipants,
  type BotTeamLiveEventPayload,
  type BotTeamParticipant,
  type BotSummary,
} from '../src/shared/bots'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { BotToolRegistry, evaluateRegisteredBotToolPolicy } from '../src/main/botToolRegistry'
import { registerCommunicationBotTools } from '../src/main/botCommunication'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-channels-unit-'): Promise<string> {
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
}

interface FakeToolResult {
  text: string
  details?: unknown
  isError?: boolean
  blocked?: boolean
}

function createFakeChannelBackend(options: {
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, args: Record<string, unknown>, toolCallId?: string) => Promise<FakeToolResult>
  }) => Promise<void> | void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const promptCalls: Array<{ sessionId: string; message: string }> = []
  let tcSeq = 0

  const backend: AiBackend = {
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
    async createChatSession(sessionOptions: CreateChatSessionOptions) {
      createdSessions.push(sessionOptions)
      const sessionId = sessionOptions.sessionId ?? 'session'
      let streaming = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile = sessionOptions.sessionFile
      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.writeFile(sessionFile, '', 'utf8')
      }

      const callTool = async (
        toolName: string,
        args: Record<string, unknown>,
        toolCallId = `tc-${++tcSeq}`,
      ): Promise<FakeToolResult> => {
        const decision = await sessionOptions.beforeToolCall({
          toolCallId,
          toolName,
          input: args,
        })
        if (decision?.block) {
          emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, args) })
          emit({ type: 'tool_end', id: toolCallId, isError: true, output: decision.reason })
          return { text: decision.reason, blocked: true, isError: true }
        }
        const tool = (sessionOptions.toolSet?.customTools ?? sessionOptions.customTools ?? []).find(
          (item) => item.name === toolName,
        )
        if (!tool) throw new Error(`Custom tool ${toolName} not found`)
        emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, args) })
        const result = await tool.execute(args)
        emit({ type: 'tool_end', id: toolCallId, isError: Boolean(result.isError), output: result.text })
        return { text: result.text, details: result.details, isError: Boolean(result.isError) }
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt(message) {
          streaming = true
          promptCalls.push({ sessionId, message })
          try {
            if (options.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                sessionOptions,
                emit,
                callTool,
              })
            } else {
              emit({ type: 'text', delta: `OK from ${sessionId}` })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            streaming = false
          }
        },
        async compact() {
          emit({ type: 'notice', tone: 'info', text: 'Compacted conversation.' })
          return { summary: 'Compacted summary', tokensBefore: 5000 }
        },
        async steer() {},
        async abort() {},
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        dispose() {},
      }
      return handle
    },
    shutdown() {},
  }

  return { backend, createdSessions, promptCalls }
}

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 4_000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('Timed out waiting for condition')
}

describe('v23 -> v24 migration: nested tree flattening, channel event seeding, and cursor initialization', () => {
  it('flattens nested sub-bot trees to top-level channel owners, seeds channel.created & bot.joined without backfilling chat history, and initializes cursors at latest seq', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v23 database with a 4-level nested tree (root -> child -> grandchild -> great-grandchild) + existing chat messages.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 23) })

    const insertBotSql = raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, group_id, created_at, updated_at, about, settings, greeted, unread, pinned, avatar_kind, avatar_color, avatar_emoji)
       VALUES (?, ?, ?, NULL, ?, ?, '', '{}', 0, 0, 0, 'emoji', 'blue', '🤖')`,
    )
    insertBotSql.run('bot-root', 'Root Owner', null, 1000, 1000)
    insertBotSql.run('bot-child', 'Child Worker', 'bot-root', 2000, 2000)
    insertBotSql.run('bot-grand', 'Grandchild Worker', 'bot-child', 3000, 3000)
    insertBotSql.run('bot-great', 'Great Grandchild', 'bot-grand', 4000, 4000)
    insertBotSql.run('bot-other', 'Other Root', null, 5000, 5000)

    // Existing bot_messages must remain untouched and NOT backfilled into bot_channel_events.
    raw
      .prepare(
        `INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at) VALUES (?, 'user', 'text', ?, 'Old chat message', 1500)`,
      )
      .run('bot-root', JSON.stringify({ kind: 'user', text: 'Old chat message', at: 1500 }))
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.close()

    // Open with latest migrator -> runs v24..v33.
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(38)

    // All descendants are reparented directly to bot-root.
    expect(db.getBot('bot-root')?.parentBotId).toBeNull()
    expect(db.getBot('bot-child')?.parentBotId).toBe('bot-root')
    expect(db.getBot('bot-grand')?.parentBotId).toBe('bot-root')
    expect(db.getBot('bot-great')?.parentBotId).toBe('bot-root')
    expect(db.getBot('bot-other')?.parentBotId).toBeNull()

    // Existing bot_messages transcript untouched.
    expect(db.listMessages('bot-root')).toHaveLength(1)
    expect(db.listMessages('bot-root')[0].searchText).toBe('Old chat message')

    // Team events seeded & normalized by v33: team.created + bot.joined (leader) + 3 members = 5 events; zero message.posted backfill.
    const rootPage = db.listTeamEventsPage('bot-root')
    expect(rootPage.events.map((e) => [e.seq, e.type, e.actorBotId])).toEqual([
      [1, 'team.created', 'bot-root'],
      [2, 'bot.joined', 'bot-root'],
      [3, 'bot.joined', 'bot-child'],
      [4, 'bot.joined', 'bot-grand'],
      [5, 'bot.joined', 'bot-great'],
    ])
    expect(rootPage.events.some((e) => e.type === 'message.posted')).toBe(false)

    // Every migrated member starts caught up to the team's migrated latest seq (5), so migration events are NOT replayed as unread work.
    for (const memberId of ['bot-root', 'bot-child', 'bot-grand', 'bot-great']) {
      expect(db.getTeamCursor('bot-root', memberId)?.lastSeenSeq).toBe(5)
      const batch = db.consumeTeamEvents('bot-root', memberId)
      expect(batch.events).toEqual([])
      expect(batch.highWaterMark).toBe(5)
      expect(batch.latestSeq).toBe(5)
      expect(batch.hasMore).toBe(false)
    }

    // Other team seeded independently (seq starts at 1 per team).
    const otherPage = db.listTeamEventsPage('bot-other')
    expect(otherPage.events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'team.created'],
      [2, 'bot.joined'],
    ])
    expect(db.getTeamCursor('bot-other', 'bot-other')?.lastSeenSeq).toBe(2)

    // New nesting is disallowed after migration.
    expect(() =>
      db.insertBot({
        id: 'bot-nested-attempt',
        name: 'Forbidden',
        parentBotId: 'bot-child',
        createdAt: 6000,
        updatedAt: 6000,
        about: '',
        model: null,
        reasoningEffort: null,
        settings: { showThinkingAndTools: false },
        piSessionFile: null,
        greeted: false,
        lastMessage: null,
        lastMessageAt: null,
        unread: 0,
      }),
    ).toThrow(/team members cannot create|sub-bots cannot create/i)
  })
})

describe('Pure mention resolution, ambiguity, fan-out rejection, and rename-safe projection', () => {
  const members = [
    { id: 'bot-owner', name: 'Lead' },
    { id: 'bot-w1', name: 'Docs Worker' },
    { id: 'bot-dup1', name: 'Helper' },
    { id: 'bot-dup2', name: 'Helper' },
  ]

  it('resolves unique @<slug> mentions, rejects display names/canonical IDs with @<slug> hints, and rejects unknown, self, legacy duplicates, and multi-recipient fan-out', () => {
    // Valid slug mention (case-insensitive)
    expect(
      resolveExplicitTeamMention({ rawMention: '@docs-worker', senderBotId: 'bot-owner', members }),
    ).toEqual({
      ok: true,
      mention: { botId: 'bot-w1', nameAtSend: 'Docs Worker' },
    })

    // Case-insensitive slug match
    expect(
      resolveExplicitTeamMention({ rawMention: 'DOCS-WORKER', senderBotId: 'bot-owner', members }),
    ).toEqual({
      ok: true,
      mention: { botId: 'bot-w1', nameAtSend: 'Docs Worker' },
    })

    // Display name with spaces is rejected with @<slug> guidance
    const displayNameRes = resolveExplicitTeamMention({
      rawMention: '@Docs Worker',
      senderBotId: 'bot-owner',
      members,
    })
    expect(displayNameRes.ok).toBe(false)
    if (!displayNameRes.ok) {
      expect(displayNameRes.code).toBe('invalid_mention')
      expect(displayNameRes.reason).toContain('@docs-worker')
    }

    // Legacy duplicate names fail atomically with rename guidance (never suggesting canonical @<id>!).
    const ambig = resolveExplicitTeamMention({ rawMention: '@Helper', senderBotId: 'bot-owner', members })
    expect(ambig.ok).toBe(false)
    if (!ambig.ok) {
      expect(ambig.code).toBe('ambiguous_mention')
      expect(ambig.candidates).toEqual([
        { botId: 'bot-dup1', name: 'Helper' },
        { botId: 'bot-dup2', name: 'Helper' },
      ])
      expect(ambig.reason).toContain('Rename')
      expect(ambig.reason).not.toContain('@bot-dup1')
      expect(ambig.reason).not.toContain('@bot-dup2')
    }

    // Unknown name rejected.
    const unknown = resolveExplicitTeamMention({ rawMention: '@Ghost', senderBotId: 'bot-owner', members })
    expect(unknown).toMatchObject({ ok: false, code: 'unknown_mention' })

    // Self-mention rejected.
    const self = resolveExplicitTeamMention({ rawMention: '@Lead', senderBotId: 'bot-owner', members })
    expect(self).toMatchObject({ ok: false, code: 'self_mention' })

    // Group/fan-out multi-mention rejected.
    const fanout = resolveExplicitTeamMention({
      rawMention: '@lead @docs-worker',
      senderBotId: 'bot-dup1',
      members,
    })
    expect(fanout).toMatchObject({ ok: false, code: 'multiple_recipients' })

    // Inline text extraction resolves @<slug>, ignores emails, and rejects multi-recipient fan-out.
    expect(
      resolveTeamMentionFromText({
        text: 'Hey @docs-worker please check user@example.com',
        senderBotId: 'bot-owner',
        members,
      }),
    ).toEqual({
      ok: true,
      mention: { botId: 'bot-w1', nameAtSend: 'Docs Worker' },
    })

    expect(
      resolveTeamMentionFromText({
        text: '@lead and @docs-worker please sync',
        senderBotId: 'bot-dup1',
        members,
      }),
    ).toMatchObject({ ok: false, code: 'multiple_recipients' })
  })

  it('projects mentions to current bot names and falls back to nameAtSend when deleted without mutating events', () => {
    const mentions = [{ botId: 'bot-w1', nameAtSend: 'Docs Worker' }]
    // Renamed to "Release Scribe"
    const renamedMap = new Map<string, string>([['bot-w1', 'Release Scribe']])
    expect(projectTeamMessageText('Please @Docs Worker review this.', mentions, renamedMap)).toBe(
      'Please @Release Scribe review this.',
    )

    // Deleted bot -> falls back to nameAtSend
    const deletedMap = new Map<string, string>()
    expect(projectTeamMessageText('Please @Docs Worker review this.', mentions, deletedMap)).toBe(
      'Please @Docs Worker review this.',
    )

    // Summary formatting also projects current name / falls back to snapshot
    const ev = {
      teamId: 'bot-owner',
      seq: 7,
      type: 'message.posted' as const,
      actorBotId: 'bot-owner',
      payload: {
        senderBotId: 'bot-owner',
        senderNameAtSend: 'Lead',
        recipientBotId: 'bot-w1',
        mentions,
        text: 'Check @Docs Worker notes',
      },
      at: 1000,
    }
    expect(formatTeamEventSummary(ev, new Map([['bot-owner', 'Principal'], ['bot-w1', 'Release Scribe']]))).toContain(
      '@principal → @release-scribe: Check @Release Scribe notes',
    )
    expect(formatTeamEventSummary(ev, new Map())).toContain('@lead → @docs-worker: Check @Docs Worker notes')
  })
})

describe('Durable team event stream, cursors, read_team catch-up, mentions, and lifecycle', () => {
  it('enforces bounded pagination, atomic monotonic cursor advancement, no skipping, and newly joined sub-bot cursor initialization', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    db.insertBot({
      id: 'owner-1',
      name: 'Owner',
      parentBotId: null,
      createdAt: 1000,
      updatedAt: 1000,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    // Leader starts at seq 2 (team.created + leader bot.joined).
    expect(db.getTeamCursor('owner-1', 'owner-1')?.lastSeenSeq).toBe(2)

    // Append 5 message events before sub-bot joins (seq 3..7).
    for (let i = 1; i <= 5; i++) {
      const ev = db.appendTeamEvent({
        teamId: 'owner-1',
        type: 'message.posted',
        actorBotId: 'owner-1',
        payload: {
          senderBotId: 'owner-1',
          senderNameAtSend: 'Owner',
          recipientBotId: 'owner-1',
          mentions: [{ botId: 'owner-1', nameAtSend: 'Owner' }],
          text: `Pre-join event ${i}`,
        },
        at: 1000 + i * 10,
      })
      expect(ev.seq).toBe(2 + i)
    }

    // Newly joined sub-bot starts cursor at its bot.joined seq (8), so it never replays pre-join events 1..7.
    db.insertBot({
      id: 'sub-1',
      name: 'Sub One',
      parentBotId: 'owner-1',
      createdAt: 2000,
      updatedAt: 2000,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    expect(db.getTeamCursor('owner-1', 'sub-1')?.lastSeenSeq).toBe(8)
    expect(db.consumeTeamEvents('owner-1', 'sub-1').events).toEqual([])

    // Append 3 more events after sub-1 joined (seq 9, 10, 11).
    for (let i = 1; i <= 3; i++) {
      db.appendTeamEvent({
        teamId: 'owner-1',
        type: 'message.posted',
        actorBotId: 'owner-1',
        payload: {
          senderBotId: 'owner-1',
          senderNameAtSend: 'Owner',
          recipientBotId: 'sub-1',
          mentions: [{ botId: 'sub-1', nameAtSend: 'Sub One' }],
          text: `Post-join ${i}`,
        },
        at: 2000 + i * 10,
      })
    }

    // Bounded pagination with limit=2 reads seq 9, 10 -> advances cursor to 10 (never skips 11, never advances past batch).
    const page1 = db.consumeTeamEvents('owner-1', 'sub-1', { limit: 2, now: 3000 })
    expect(page1.events.map((e) => e.seq)).toEqual([9, 10])
    expect(page1.previousHighWaterMark).toBe(8)
    expect(page1.highWaterMark).toBe(10)
    expect(page1.latestSeq).toBe(11)
    expect(page1.hasMore).toBe(true)
    expect(db.getTeamCursor('owner-1', 'sub-1')?.lastSeenSeq).toBe(10)

    // Next batch reads seq 11 -> advances cursor to 11, hasMore = false.
    const page2 = db.consumeTeamEvents('owner-1', 'sub-1', { limit: 2, now: 3100 })
    expect(page2.events.map((e) => e.seq)).toEqual([11])
    expect(page2.previousHighWaterMark).toBe(10)
    expect(page2.highWaterMark).toBe(11)
    expect(page2.latestSeq).toBe(11)
    expect(page2.hasMore).toBe(false)

    // Calling setTeamCursor with a lower seq must never move the cursor backward.
    expect(db.setTeamCursor('owner-1', 'sub-1', 3, 3200).lastSeenSeq).toBe(11)

    // Subsequent read returns empty without changing highWaterMark.
    const page3 = db.consumeTeamEvents('owner-1', 'sub-1', { limit: 10, now: 3300 })
    expect(page3.events).toEqual([])
    expect(page3.highWaterMark).toBe(11)
    expect(page3.hasMore).toBe(false)
  })

  it('delivers @mention & symmetric sibling messages with wake-up seq metadata, preserves sender cursor, survives restart/compaction, and emits live team events', async () => {
    const dir = await makeTempDir()
    const bus = createEventBus()
    const liveTeamEvents: BotTeamLiveEventPayload[] = []
    bus.subscribe('bot.team', (payload) => {
      liveTeamEvents.push(payload)
    })

    const toolResults: Record<string, FakeToolResult> = {}
    const receivedPrompts: Array<{ sessionId: string; message: string }> = []
    let ownerId = ''
    let workerAId = ''
    let workerBId = ''
    let peerRootId = ''

    const makeBackend = () =>
      createFakeChannelBackend({
        onPrompt: async ({ sessionId, message, emit, callTool }) => {
          receivedPrompts.push({ sessionId, message })
          if (message.includes('MENTION_WORKER_A')) {
            toolResults.mentionA = await callTool('post_team_message', {
              text: '@worker-a Please analyze module X',
            })
            // Try invalid self-mention and unknown mention -> must NOT append team events.
            toolResults.selfMention = await callTool('post_team_message', {
              text: '@Coordinator Talking to myself',
            })
            toolResults.unknownMention = await callTool('post_team_message', {
              text: '@Nobody Hello?',
            })
            // Cross-team top-level peer message -> accepted via message_bot, NOT in family team stream.
            toolResults.peerMsg = await callTool('message_bot', {
              botId: peerRootId,
              text: 'Cross-team ping',
            })
          } else if (sessionId === workerAId && message.includes('Please analyze module X')) {
            toolResults.workerACatchUp = await callTool('read_team', {})
            // Sibling-to-sibling mention inside same flat team via post_team_message!
            toolResults.siblingMsg = await callTool('post_team_message', {
              text: '@worker-b Cross-check module X results',
            })
            // Satisfy Worker A's team obligation silently so settle stays clean.
            await callTool('respond_to_team_message', { noResponse: true })
            // Sub-bot trying to create sub-bot -> rejected server-side!
            toolResults.subCreate = await callTool('create_bot', {
              name: 'Illegal Nested',
              about: 'Should fail.',
            })
            // Sub-bot trying to stop sibling -> rejected server-side (leader-only)!
            toolResults.subStop = await callTool('stop_bot', { botId: workerBId })
            // Sub-bot inspecting sibling -> allowed!
            toolResults.subStatus = await callTool('bot_status', { botId: workerBId })
          } else if (sessionId === workerBId && message.includes('Cross-check module X results')) {
            toolResults.workerBCatchUp = await callTool('read_team', { limit: 10 })
            await callTool('respond_to_team_message', { noResponse: true })
          } else if (message.includes('READ_AFTER_RESTART')) {
            toolResults.afterRestartRead = await callTool('read_team', {})
          }
          emit({ type: 'text', delta: `Handled by ${sessionId}` })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        },
      })

    const sharedCatalog = new BotToolRegistry()
    const fake1 = makeBackend()
    const mgr1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      eventBus: bus,
      toolCatalog: sharedCatalog,
    })
    closeables.push(() => mgr1.shutdown())

    // Verify read_team and post_team_message registered in tool catalog with expected category and auditing behavior.
    const readTeamEntry = sharedCatalog.get('read_team')
    expect(readTeamEntry).toMatchObject({
      category: 'communication',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
    })
    const postTeamEntry = sharedCatalog.get('post_team_message')
    expect(postTeamEntry).toMatchObject({
      category: 'communication',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
    })

    const owner = await mgr1.api.create({ name: 'Coordinator', about: 'Lead.' })
    const peer = await mgr1.api.create({ name: 'Other Lead', about: 'Other team.' })
    const workerA = await mgr1.api.create({ name: 'Worker A', about: 'Analyst.', parentBotId: owner.id })
    const workerB = await mgr1.api.create({ name: 'Worker B', about: 'Reviewer.', parentBotId: owner.id })
    ownerId = owner.id
    workerAId = workerA.id
    workerBId = workerB.id
    peerRootId = peer.id

    // Trigger @mention from leader -> Worker A -> sibling @mention Worker B
    await mgr1.api.prompt(owner.id, 'MENTION_WORKER_A')
    await waitFor(
      () => Boolean(toolResults.workerBCatchUp && toolResults.peerMsg && toolResults.subStatus),
      (done) => done,
    )

    // Verify accepted mention delivery & rejections
    expect(toolResults.mentionA.isError).toBe(false)
    expect(toolResults.selfMention.isError).toBe(true)
    expect(toolResults.unknownMention.isError).toBe(true)
    expect(toolResults.peerMsg.isError).toBe(false)
    expect(toolResults.siblingMsg.isError).toBe(false)
    expect(toolResults.subCreate.isError).toBe(true)
    expect(toolResults.subCreate.text).toMatch(/team members cannot create|sub-bots cannot create/i)
    expect(toolResults.subStop.isError).toBe(true)
    expect(toolResults.subStatus.isError).toBe(false)

    // Verify mention wake-up prompt included team/seq metadata and read_team instruction (without mentioning message_bot).
    const workerAWake = receivedPrompts.find(
      (p) => p.sessionId === workerAId && p.message.includes('Please analyze module X'),
    )
    expect(workerAWake?.message).toContain('<turn-instructions>')
    expect(workerAWake?.message).toContain(`team: ${ownerId}`)
    expect(workerAWake?.message).toContain('read_team')
    expect(workerAWake?.message).not.toContain('message_bot')

    // Verify Worker A's catch-up saw the message.posted event targeting it.
    expect(toolResults.workerACatchUp.isError).toBe(false)
    expect(toolResults.workerACatchUp.text).toContain('Please analyze module X')

    // Verify Worker B's catch-up saw the sibling mention from Worker A.
    expect(toolResults.workerBCatchUp.isError).toBe(false)
    expect(toolResults.workerBCatchUp.text).toContain('Cross-check module X results')

    // Verify cross-team peer message did NOT appear in owner's team stream.
    const teamBeforeRestart = await mgr1.api.getTeam(owner.id)
    expect(teamBeforeRestart.events.some((e) => e.type === 'message.posted' && e.payload.text === 'Cross-team ping')).toBe(
      false,
    )
    // Verify rejected self/unknown mentions did NOT emit team events.
    expect(teamBeforeRestart.events.some((e) => e.type === 'message.posted' && e.payload.text === 'Talking to myself')).toBe(
      false,
    )
    expect(teamBeforeRestart.events.some((e) => e.type === 'message.posted' && e.payload.text === 'Hello?')).toBe(
      false,
    )
    // Verify bot.turn.settled events were appended when Worker A & Worker B settled.
    expect(teamBeforeRestart.events.some((e) => e.type === 'bot.turn.settled')).toBe(true)
    // Verify live event bus published bots:team events.
    expect(liveTeamEvents.some((ev) => ev.teamId === owner.id && ev.event.type === 'message.posted')).toBe(true)

    // Sender cursor behavior: posting did NOT advance owner's cursor (owner never called read_team yet -> still at 2!).
    const ownerParticipant = teamBeforeRestart.participants.find((p) => p.botId === owner.id)
    expect(ownerParticipant?.highWaterMark).toBe(2)

    // Rename Worker A -> appends bot.renamed without rewriting historical message.posted event!
    await mgr1.api.update(workerA.id, { name: 'Analyst Prime' })
    const afterRename = await mgr1.api.getTeam(owner.id)
    const renamedEv = afterRename.events.find((e) => e.type === 'bot.renamed')
    expect(renamedEv).toMatchObject({
      type: 'bot.renamed',
      payload: { botId: workerA.id, previousName: 'Worker A', newName: 'Analyst Prime' },
    })
    const historicalPost = afterRename.events.find(
      (e) => e.type === 'message.posted' && e.payload.text.includes('Please analyze module X'),
    )
    expect(historicalPost?.type === 'message.posted' && historicalPost.payload.mentions[0]).toEqual({
      botId: workerA.id,
      nameAtSend: 'Worker A',
    })

    // Compact owner, shut down manager (simulating restart + compaction), reopen fresh manager -> owner catches up deterministically from its persisted cursor (seq 2)!
    await mgr1.api.compact(owner.id)
    await mgr1.shutdown()

    const fake2 = makeBackend()
    const mgr2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr2.shutdown())

    await mgr2.api.prompt(owner.id, 'READ_AFTER_RESTART')
    await waitFor(() => toolResults.afterRestartRead, (v) => Boolean(v))

    const catchUpDetails = toolResults.afterRestartRead.details as {
      previousHighWaterMark: number
      highWaterMark: number
      latestSeq: number
      events: Array<{ seq: number; type: string }>
    }
    expect(catchUpDetails.previousHighWaterMark).toBe(2)
    expect(catchUpDetails.highWaterMark).toBe(catchUpDetails.latestSeq)
    expect(catchUpDetails.events.some((e) => e.type === 'message.posted')).toBe(true)
    expect(catchUpDetails.events.some((e) => e.type === 'bot.renamed')).toBe(true)
    // Projected read_team text uses the renamed current name "Analyst Prime"!
    expect(toolResults.afterRestartRead.text).toContain('Analyst Prime')
  })

  it('handles sub-bot deletion retaining team history with bot.left, and root cascade deletion wiping sub-bots, homes, events, and cursors', async () => {
    const dir = await makeTempDir()
    const fake = createFakeChannelBackend({})
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const subA = await mgr.api.create({ name: 'Sub Alpha', about: '', parentBotId: owner.id })
    const subB = await mgr.api.create({ name: 'Sub Beta', about: '', parentBotId: owner.id })

    expect(existsSync(subA.homeDir)).toBe(true)
    expect(existsSync(subB.homeDir)).toBe(true)

    // Delete individual sub-bot subA: home/transcript/cursor removed, bot.left appended, team history retained.
    await mgr.api.delete(subA.id)
    expect(existsSync(subA.homeDir)).toBe(false)
    expect(existsSync(subB.homeDir)).toBe(true)

    const teamAfterSubDelete = await mgr.api.getTeam(owner.id)
    expect(teamAfterSubDelete.events.some((e) => e.type === 'bot.left' && e.payload.botId === subA.id)).toBe(true)
    const leftParticipant = teamAfterSubDelete.participants.find((p) => p.botId === subA.id)
    expect(leftParticipant).toMatchObject({
      botId: subA.id,
      name: 'Sub Alpha',
      status: 'left',
      highWaterMark: null,
    })
    // Cursor for deleted sub-bot was cascade-removed.
    const db = mgr.getDb()!
    expect(db.getTeamCursor(owner.id, subA.id)).toBeNull()

    // Delete root leader: cascades deletion of subB (home + DB row), team events, and cursors.
    await mgr.api.delete(owner.id)
    expect(existsSync(owner.homeDir)).toBe(false)
    expect(existsSync(subB.homeDir)).toBe(false)
    expect(db.getBot(owner.id)).toBeNull()
    expect(db.getBot(subB.id)).toBeNull()
    expect(db.listTeamEventsPage(owner.id).events).toEqual([])
    expect(db.listTeamCursors(owner.id)).toEqual([])
  })

  it('attaches sub-bots under their root parent in buildBotListViewModel while keeping section rows top-level and aggregating child activity', () => {
    const makeSummary = (overrides: Partial<BotSummary> & { id: string; name: string }): BotSummary => ({
      parentBotId: null,
      groupId: null,
      about: '',
      createdAt: 1000,
      updatedAt: 1000,
      model: null,
      resolvedModel: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      mcpServers: [],
      homeDir: `/tmp/${overrides.id}`,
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
    })

    const root1 = makeSummary({ id: 'r1', name: 'Root 1', pinned: true, lastMessageAt: 1000, unread: 1 })
    const root2 = makeSummary({ id: 'r2', name: 'Root 2', lastMessageAt: 2000, unread: 2 })
    const sub1 = makeSummary({ id: 's1', name: 'Sub 1', parentBotId: 'r1', lastMessageAt: 9000, unread: 5, busy: true })
    const sub2 = makeSummary({ id: 's2', name: 'Sub 2', parentBotId: 'r2', lastMessageAt: 9500, unread: 7, pinned: true })

    // Flat mode: even when a sub-bot has pinned: true, it never forces sectioned mode or top-level promotion.
    // Orphan sub1 (r1 missing) is safely omitted; sub2 attaches under r2.
    const flat = buildBotListViewModel([root2, sub1, sub2], [], defaultBotBuiltinGroupCollapseState())
    expect(flat.isFlat).toBe(true)
    expect(flat.flatBots.map((b) => b.id)).toEqual(['r2'])
    expect(flat.flatRows.map((r) => r.bot.id)).toEqual(['r2'])
    expect(flat.flatRows[0].children.map((c) => c.bot.id)).toEqual(['s2'])
    expect(flat.flatRows[0].childActivity).toEqual({
      count: 1,
      unreadCount: 7,
      hasBusy: false,
      hasWaitingApproval: false,
      activeTaskCount: 0,
    })

    // Sectioned mode: section.rows stay top-level only (topLevelCount=1), while children attach to their
    // root parent row and section unread/busy/totalBotCount aggregate children.
    const grouped = buildBotListViewModel([root1, root2, sub1, sub2], [], defaultBotBuiltinGroupCollapseState())
    expect(grouped.isFlat).toBe(false)
    expect(grouped.sections.flatMap((s) => s.rows.map((r) => r.bot.id))).toEqual(['r1', 'r2'])
    expect(grouped.sections[0].topLevelCount).toBe(1)
    expect(grouped.sections[0].totalBotCount).toBe(2)
    expect(grouped.sections[0].unreadCount).toBe(6)
    expect(grouped.sections[0].hasBusy).toBe(true)
    expect(grouped.sections[0].rows[0].children.map((c) => c.bot.id)).toEqual(['s1'])
    expect(grouped.sections[1].topLevelCount).toBe(1)
    expect(grouped.sections[1].totalBotCount).toBe(2)
    expect(grouped.sections[1].unreadCount).toBe(9)
    expect(grouped.sections[1].rows[0].children.map((c) => c.bot.id)).toEqual(['s2'])
  })

  it('exempts read_team from communicationLimits (depth >= maxDepth and budgetRemaining === 0) while still blocking message_bot', () => {
    const registry = new BotToolRegistry()
    registerCommunicationBotTools(registry, {
      dispatchMessage: async () => ({
        ok: true,
        targetBotId: 'b',
        targetBotName: 'B',
        chain: { chainId: 'c1', hops: 1, path: ['a', 'b'] },
        queued: true,
        messageId: 'm1',
      }),
      postTeamMessage: async () => ({
        ok: true,
        teamId: 'root-1',
        teamSeq: 4,
        mentions: [{ botId: 'b', nameAtSend: 'B' }],
        deliveries: [
          {
            targetBotId: 'b',
            targetBotName: 'B',
            chain: { chainId: 'c1', hops: 1, path: ['a', 'b'] },
            queued: true,
            messageId: 'm2',
          },
        ],
      }),
      notifyUser: async () => ({
        ok: true,
        notificationId: 'n1',
        botId: 'root-1',
        botName: 'Root',
        at: 1000,
      }),
      readTeam: async () => ({
        ok: true as const,
        teamId: 'root-1',
        events: [],
        previousHighWaterMark: 0,
        highWaterMark: 0,
        latestSeq: 0,
        hasMore: false,
      }),
    })

    const readEntry = registry.get('read_team')
    const msgEntry = registry.get('message_bot')
    const postEntry = registry.get('post_team_message')

    const atMaxDepth = evaluateRegisteredBotToolPolicy(readEntry, 'read_team', { limit: 20 }, {
      botId: 'sub-1',
      communicationLimits: { depth: 5, maxDepth: 5, budgetRemaining: 10 },
    })
    expect(atMaxDepth.decision).toBe('allow')

    const exhaustedBudget = evaluateRegisteredBotToolPolicy(readEntry, 'read_team', { limit: 20 }, {
      botId: 'sub-1',
      communicationLimits: { depth: 0, maxDepth: 5, budgetRemaining: 0 },
    })
    expect(exhaustedBudget.decision).toBe('allow')

    const bothExhausted = evaluateRegisteredBotToolPolicy(readEntry, 'read_team', {}, {
      botId: 'sub-1',
      communicationLimits: { depth: 6, maxDepth: 5, budgetRemaining: 0 },
    })
    expect(bothExhausted.decision).toBe('allow')

    // Outbound message_bot and post_team_message remain subject to communicationLimits.
    const msgBlockedDepth = evaluateRegisteredBotToolPolicy(msgEntry, 'message_bot', { botId: 'root-1', text: 'hi' }, {
      botId: 'root-2',
      communicationLimits: { depth: 5, maxDepth: 5, budgetRemaining: 10 },
    })
    expect(msgBlockedDepth.decision).toBe('block')

    const msgBlockedBudget = evaluateRegisteredBotToolPolicy(msgEntry, 'message_bot', { botId: 'root-1', text: 'hi' }, {
      botId: 'root-2',
      communicationLimits: { depth: 0, maxDepth: 5, budgetRemaining: 0 },
    })
    expect(msgBlockedBudget.decision).toBe('block')

    const postBlockedDepth = evaluateRegisteredBotToolPolicy(postEntry, 'post_team_message', { text: '@Owner hi' }, {
      botId: 'sub-1',
      communicationLimits: { depth: 5, maxDepth: 5, budgetRemaining: 10 },
    })
    expect(postBlockedDepth.decision).toBe('block')

    const postBlockedBudget = evaluateRegisteredBotToolPolicy(postEntry, 'post_team_message', { text: '@Owner hi' }, {
      botId: 'sub-1',
      communicationLimits: { depth: 0, maxDepth: 5, budgetRemaining: 0 },
    })
    expect(postBlockedBudget.decision).toBe('block')
  })
})

describe('Team-only sub-bots (#167 / #223): tool removal, server-side rejection, no duplicate message.posted, and canonical settle wake', () => {
  it('omits message_bot from sub-bot tool catalog, rejects sub-bot message_bot calls server-side (policy + direct bypass) with zero delivery/wake, and rejects leader message_bot targeting foreign sub-bots', async () => {
    const dir = await makeTempDir('opengit-ch-only-')
    const sharedCatalog = new BotToolRegistry()
    const toolResults: Record<string, FakeToolResult> = {}
    const wokenBots: string[] = []
    let ownerId = ''
    let subAId = ''
    let subBId = ''
    let otherOwnerId = ''
    let otherSubId = ''

    const fake = createFakeChannelBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        wokenBots.push(sessionId)
        if (sessionId === ownerId && message.includes('OWNER_TESTS')) {
          // Leader calling message_bot targeting own team member -> allowed (no team events)
          toolResults.ownerMsgOwnSub = await callTool('message_bot', {
            botId: subAId,
            text: 'Direct message to own team member',
          })
          // Leader trying message_bot targeting another team's member -> rejected!
          toolResults.ownerMsgOtherSub = await callTool('message_bot', {
            botId: otherSubId,
            text: 'Should be rejected for foreign team member',
          })
          // Leader trying message_bot with @mention -> rejected!
          toolResults.ownerMsgMention = await callTool('message_bot', {
            mention: '@Sub A',
            text: 'Should be rejected mention compat',
          })
          // Leader trying post_team_message targeting cross-team top-level peer -> rejected!
          toolResults.ownerPostToPeer = await callTool('post_team_message', {
            text: `@${otherOwnerId} Should not cross teams`,
          })
          // Leader calling message_bot targeting top-level peer -> succeeds, zero message.posted!
          toolResults.ownerMsgPeer = await callTool('message_bot', {
            botId: otherOwnerId,
            text: 'Hello top-level peer',
          })
        } else if (sessionId === subAId && message.includes('SUB_TESTS')) {
          toolResults.subMsgOwner = await callTool('message_bot', {
            botId: ownerId,
            text: 'Sub trying message_bot to leader',
          })
          toolResults.subMsgSibling = await callTool('message_bot', {
            botId: subBId,
            text: 'Sub trying message_bot to sibling',
          })
          toolResults.subMsgPeer = await callTool('message_bot', {
            botId: otherOwnerId,
            text: 'Sub trying message_bot to peer',
          })
          // Team member using post_team_message to sibling -> succeeds!
          toolResults.subPostSibling = await callTool('post_team_message', {
            text: '@sub-b Team-only hello to Sub B',
          })
        } else if (sessionId === subBId && message.includes('Team-only hello to Sub B')) {
          await callTool('respond_to_team_message', { noResponse: true })
        }
        emit({ type: 'text', delta: `Done ${sessionId}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: sharedCatalog,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner One', about: 'Root.' })
    const subA = await mgr.api.create({ name: 'Sub A', about: 'Worker A.', parentBotId: owner.id })
    const subB = await mgr.api.create({ name: 'Sub B', about: 'Worker B.', parentBotId: owner.id })
    const otherOwner = await mgr.api.create({ name: 'Owner Two', about: 'Peer root.' })
    const otherSub = await mgr.api.create({ name: 'Foreign Sub', about: 'Other worker.', parentBotId: otherOwner.id })
    ownerId = owner.id
    subAId = subA.id
    subBId = subB.id
    otherOwnerId = otherOwner.id
    otherSubId = otherSub.id

    // Verify AGENTS.md guidance differs cleanly for top-level team leader vs team member.
    const ownerAgentsMd = await fs.readFile(path.join(owner.homeDir, 'AGENTS.md'), 'utf8')
    const subAgentsMd = await fs.readFile(path.join(subA.homeDir, 'AGENTS.md'), 'utf8')
    expect(ownerAgentsMd).toContain('post_team_message')
    expect(ownerAgentsMd).toContain('Direct requests (`message_bot`, team members or top-level peers, no team events)')
    expect(ownerAgentsMd).toContain('respond_to_message')
    expect(subAgentsMd).toContain('Direct requests (`message_bot`, team leader or top-level peers, no team events)')
    expect(subAgentsMd).toContain('respond_to_message')
    expect(subAgentsMd).toContain('post_team_message')
    expect(subAgentsMd).toContain('read_team')

    // 1. Run leader tests
    await mgr.api.prompt(owner.id, 'OWNER_TESTS')
    await waitFor(
      () => Boolean(toolResults.ownerMsgPeer && wokenBots.includes(otherOwnerId) && wokenBots.includes(subAId)),
      (v) => v,
    )

    // #169 supersedes #167 direct-messaging bans: leader -> direct team member message_bot is ALLOWED (with zero team events).
    expect(toolResults.ownerMsgOwnSub.isError).toBe(false)
    // Leader -> another team's member is still rejected.
    expect(toolResults.ownerMsgOtherSub.isError).toBe(true)
    // @<name> mention via message_bot is still rejected (must use post_team_message).
    expect(toolResults.ownerMsgMention.isError).toBe(true)
    // Cross-team peer via post_team_message is still rejected (must use message_bot).
    expect(toolResults.ownerPostToPeer.isError).toBe(true)
    expect(toolResults.ownerPostToPeer.text).toMatch(/message_bot/i)
    // Top-level -> top-level peer message_bot still works.
    expect(toolResults.ownerMsgPeer.isError).toBe(false)

    // Verify leader session toolSet HAS message_bot, respond_to_message, post_team_message, and read_team.
    const ownerSession = fake.createdSessions.find((s) => s.sessionId === owner.id)!
    expect(ownerSession.toolSet?.activeTools).toContain('message_bot')
    expect(ownerSession.toolSet?.activeTools).toContain('respond_to_message')
    expect(ownerSession.toolSet?.activeTools).toContain('post_team_message')
    expect(ownerSession.toolSet?.activeTools).toContain('read_team')
    expect(ownerSession.toolSet?.customTools.some((t) => t.name === 'message_bot')).toBe(true)
    expect(ownerSession.toolSet?.customTools.some((t) => t.name === 'respond_to_message')).toBe(true)

    // Neither leader's nor peer's team has any message.posted or bot.turn.settled from direct message_bot!
    const ownerTeamAfterPeer = await mgr.api.getTeam(owner.id)
    const peerTeamAfterPeer = await mgr.api.getTeam(otherOwner.id)
    expect(ownerTeamAfterPeer.events.filter((e) => e.type === 'message.posted')).toHaveLength(0)
    expect(ownerTeamAfterPeer.events.filter((e) => e.type === 'bot.turn.settled')).toHaveLength(0)
    expect(peerTeamAfterPeer.events.filter((e) => e.type === 'message.posted')).toHaveLength(0)
    // Foreign Sub was never woken by rejected message_bot calls!
    expect(wokenBots).not.toContain(otherSubId)

    // 2. Run team member tests
    await mgr.api.prompt(subA.id, 'SUB_TESTS')
    await waitFor(() => Boolean(toolResults.subPostSibling && wokenBots.includes(subBId)), (v) => v)

    // Team member session toolSet includes message_bot, respond_to_message, post_team_message, read_team, and notify_user.
    const subASession = fake.createdSessions.find((s) => s.sessionId === subA.id)!
    expect(subASession.toolSet?.activeTools).toContain('message_bot')
    expect(subASession.toolSet?.activeTools).toContain('respond_to_message')
    expect(subASession.toolSet?.activeTools).toContain('post_team_message')
    expect(subASession.toolSet?.activeTools).toContain('read_team')
    expect(subASession.toolSet?.activeTools).toContain('notify_user')

    // Team member -> team leader and external top-level peer message_bot SUCCEED (no team event);
    // sibling is rejected with team hint; foreign team member returns generic not_found (zero leakage)!
    expect(toolResults.subMsgOwner.isError).toBe(false)
    expect(toolResults.subMsgSibling.isError).toBe(true)
    expect(toolResults.subMsgSibling.text).toMatch(/team leader/i)
    expect(toolResults.subMsgSibling.text).toMatch(/top-level peer/i)
    expect(toolResults.subMsgSibling.text).toMatch(/post_team_message/i)
    expect(toolResults.subMsgPeer.isError).toBe(false)

    // Direct bypass of beforeToolCall on sharedCatalog: sub-bot targeting foreign sub-bot or leader targeting foreign sub-bot
    // MUST fail server-side with generic not_found (zero discovery/leakage, zero delivery or wake)!
    const wokenBeforeBypass = wokenBots.length
    const directSubBypass = await sharedCatalog.executeCatalogTool(
      'message_bot',
      { botId: otherSub.id, text: 'Bypass attempt to foreign sub-bot' },
      {
        botId: subA.id,
        botName: subA.name,
        profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'Test', email: 't@example.com' },
      },
      { enforceWorkflowEligible: false },
    )
    expect(directSubBypass.isError).toBe(true)
    expect(directSubBypass.text).toMatch(/not found|not visible/i)
    expect(directSubBypass.text).not.toContain('Foreign Sub')
    expect(directSubBypass.details).toMatchObject({ delivered: false, code: 'not_found' })

    const directOwnerForeignSubBypass = await sharedCatalog.executeCatalogTool(
      'message_bot',
      { botId: otherSub.id, text: 'Owner bypass to foreign sub-bot' },
      {
        botId: owner.id,
        botName: owner.name,
        profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'Test', email: 't@example.com' },
      },
      { enforceWorkflowEligible: false },
    )
    expect(directOwnerForeignSubBypass.isError).toBe(true)
    expect(directOwnerForeignSubBypass.text).toMatch(/not found|not visible/i)
    expect(directOwnerForeignSubBypass.text).not.toContain('Foreign Sub')
    expect(directOwnerForeignSubBypass.details).toMatchObject({ delivered: false, code: 'not_found' })

    await new Promise((r) => setTimeout(r, 50))
    expect(wokenBots.length).toBe(wokenBeforeBypass)

    // Exactly ONE message.posted event exists in leader's team (from subA's post_team_message to subB — direct leader<->member messages created ZERO team events!).
    const ownerTeamFinal = await mgr.api.getTeam(owner.id)
    const postedEvents = ownerTeamFinal.events.filter((e) => e.type === 'message.posted')
    expect(postedEvents).toHaveLength(1)
    expect(postedEvents[0].type === 'message.posted' && postedEvents[0].payload.text).toBe('@sub-b Team-only hello to Sub B')
  })

  it('emits lifecycle-only bot.turn.settled event (never copying private assistant text) + durable team-settle leader wake with seq metadata on noResponse and continues cursor catch-up', async () => {
    const dir = await makeTempDir('opengit-ch-settle-')
    const ownerWakes: Array<{ message: string }> = []
    let ownerReadAfterSettle: FakeToolResult | null = null
    let ownerReadSecondPass: FakeToolResult | null = null
    let ownerId = ''
    let workerId = ''

    const fake = createFakeChannelBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('START_TASK')) {
          const postRes = await callTool('post_team_message', {
            text: '@Worker Inspect deployment logs',
          })
          expect(postRes.isError).toBe(false)
          emit({ type: 'text', delta: 'Delegated via team.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === workerId && message.includes('Inspect deployment logs')) {
          // Emit hidden thinking + bulky tool output + private final assistant text, then close with noResponse:
          // none of the private assistant text/thinking/tool output may leak into bot.turn.settled!
          emit({ type: 'thinking', delta: 'SECRET_HIDDEN_THINKING_999' })
          emit({ type: 'tool_start', id: 'tc-worker-1', name: 'read', summary: 'deploy.log' })
          emit({ type: 'tool_end', id: 'tc-worker-1', isError: false, output: 'SECRET_FULL_TOOL_OUTPUT_888' })
          const closeRes = await callTool('respond_to_team_message', { noResponse: true })
          expect(closeRes.isError).toBe(false)
          emit({ type: 'text', delta: 'PRIVATE_ASSISTANT_TEXT_777: internal scratchpad.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === ownerId && message.includes('Call read_team')) {
          ownerWakes.push({ message })
          ownerReadAfterSettle = await callTool('read_team', {})
          emit({ type: 'text', delta: 'Read team settle event.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === ownerId && message.includes('READ_AGAIN')) {
          ownerReadSecondPass = await callTool('read_team', {})
          emit({ type: 'text', delta: 'Checked again.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        }
      },
    })

    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Lead', about: 'Leader.' })
    const worker = await mgr.api.create({ name: 'Worker', about: 'Sub.', parentBotId: owner.id })
    ownerId = owner.id
    workerId = worker.id

    await mgr.api.prompt(owner.id, 'START_TASK')
    await waitFor(() => Boolean(ownerReadAfterSettle), (v) => v)

    // 1. Canonical bot.turn.settled event in team stream has lifecycle-only summary and NO private text, thinking, or tool output.
    const team = await mgr.api.getTeam(owner.id)
    const settleEvent = team.events.find((e) => e.type === 'bot.turn.settled')
    expect(settleEvent).toBeDefined()
    if (settleEvent?.type === 'bot.turn.settled') {
      expect(settleEvent.payload.botId).toBe(worker.id)
      expect(settleEvent.payload.status).toBe('completed')
      expect(settleEvent.payload.responseOutcome).toBe('no_response')
      expect(settleEvent.payload.summary).toContain('noResponse')
      expect(settleEvent.payload.summary).not.toContain('PRIVATE_ASSISTANT_TEXT_777')
      expect(settleEvent.payload.summary).not.toContain('SECRET_HIDDEN_THINKING_999')
      expect(settleEvent.payload.summary).not.toContain('SECRET_FULL_TOOL_OUTPUT_888')
    }

    // 2. Leader wake carried team/seq metadata and read_team instruction, WITHOUT private assistant text!
    expect(ownerWakes).toHaveLength(1)
    expect(ownerWakes[0].message).toContain('<turn-instructions>')
    expect(ownerWakes[0].message).toContain('Active turn: team settle wake')
    expect(ownerWakes[0].message).toContain(`team ${owner.id}`)
    expect(ownerWakes[0].message).toContain(`seq #${settleEvent!.seq}`)
    expect(ownerWakes[0].message).toContain('read_team')
    expect(ownerWakes[0].message).not.toContain('PRIVATE_ASSISTANT_TEXT_777')

    // 3. No direct `sub-bot-settle` system message exists in leader's bot_messages!
    const db = mgr.getDb()!
    const ownerMessages = db.listMessages(owner.id)
    expect(ownerMessages.some((m) => m.payload.includes('sub-bot-settle'))).toBe(false)
    const systemRows = ownerMessages.filter((m) => m.role === 'system')
    expect(systemRows).toHaveLength(1)
    expect(systemRows[0].payload).not.toContain('PRIVATE_ASSISTANT_TEXT_777')
    const wakePayload = JSON.parse(systemRows[0].payload) as {
      origin?: { kind: string; source?: string; teamId?: string; teamSeq?: number }
    }
    expect(wakePayload.origin).toMatchObject({
      kind: 'system',
      source: 'team-settle',
      teamId: owner.id,
      teamSeq: settleEvent!.seq,
    })

    // 4. Catch-up/read cursor behavior continues cleanly after settle wake!
    expect(ownerReadAfterSettle!.isError).toBe(false)
    expect(ownerReadAfterSettle!.text).toContain('noResponse')
    expect(ownerReadAfterSettle!.text).not.toContain('PRIVATE_ASSISTANT_TEXT_777')
    const readDetails = ownerReadAfterSettle!.details as { highWaterMark: number; latestSeq: number }
    expect(readDetails.highWaterMark).toBe(settleEvent!.seq)
    expect(db.getTeamCursor(owner.id, owner.id)?.lastSeenSeq).toBe(settleEvent!.seq)

    // Append another team event after catch-up and verify cursor resumes from settleEvent.seq without replaying earlier events.
    const nextEv = db.appendTeamEvent({
      teamId: owner.id,
      type: 'bot.renamed',
      actorBotId: worker.id,
      payload: { botId: worker.id, previousName: 'Worker', newName: 'Worker V2' },
      at: Date.now(),
    })
    await mgr.api.prompt(owner.id, 'READ_AGAIN')
    await waitFor(() => Boolean(ownerReadSecondPass), (v) => v)
    const secondDetails = ownerReadSecondPass!.details as {
      previousHighWaterMark: number
      highWaterMark: number
      events: Array<{ seq: number; type: string }>
    }
    expect(secondDetails.previousHighWaterMark).toBe(settleEvent!.seq)
    expect(secondDetails.highWaterMark).toBe(nextEv.seq)
    expect(secondDetails.events.map((e) => e.seq)).toEqual([nextEv.seq])
  })

  it('selectTeamRosterParticipants hides left participants by default, reveals them on toggle, preserves partition order, separates counts, and does not mutate input (#221)', () => {
    const makeParticipant = (
      botId: string,
      role: BotTeamParticipant['role'],
      status: BotTeamParticipant['status'],
    ): BotTeamParticipant => ({
      botId,
      name: botId,
      role,
      status,
      busy: status === 'active',
      compacting: false,
      waitingApproval: status === 'waiting',
      queuedCount: 0,
      avatarKind: 'emoji',
      avatarColor: 'blue',
      avatarEmoji: '🤖',
      avatarImageVersion: null,
      highWaterMark: status === 'left' ? null : 1,
      leftAt: status === 'left' ? 1_700_000_000_000 : null,
    })

    // 1. Empty array
    const emptyHidden = selectTeamRosterParticipants<BotTeamParticipant>([])
    expect(emptyHidden).toEqual({
      visibleParticipants: [],
      liveParticipants: [],
      deletedParticipants: [],
      liveCount: 0,
      deletedCount: 0,
      hasDeleted: false,
    })
    const emptyShown = selectTeamRosterParticipants<BotTeamParticipant>([], { showDeleted: true })
    expect(emptyShown).toEqual(emptyHidden)

    // 2. Live-only participants
    const liveOnly = Object.freeze([
      makeParticipant('owner', 'leader', 'idle'),
      makeParticipant('sub-active', 'member', 'active'),
      makeParticipant('sub-waiting', 'member', 'waiting'),
      makeParticipant('sub-idle', 'member', 'idle'),
    ])
    const liveOnlyResult = selectTeamRosterParticipants(liveOnly)
    expect(liveOnlyResult.liveCount).toBe(4)
    expect(liveOnlyResult.deletedCount).toBe(0)
    expect(liveOnlyResult.hasDeleted).toBe(false)
    expect(liveOnlyResult.visibleParticipants.map((p) => p.botId)).toEqual([
      'owner',
      'sub-active',
      'sub-waiting',
      'sub-idle',
    ])
    expect(liveOnlyResult.visibleParticipants).not.toBe(liveOnly)
    expect(liveOnlyResult.visibleParticipants).not.toBe(liveOnlyResult.liveParticipants)

    // 3. Live + multiple left participants (newest-left-first order preserved)
    const mixed = Object.freeze([
      makeParticipant('owner', 'leader', 'idle'),
      makeParticipant('sub-1', 'member', 'active'),
      makeParticipant('sub-2', 'member', 'waiting'),
      makeParticipant('left-newest', 'member', 'left'),
      makeParticipant('left-older', 'member', 'left'),
    ])
    const hiddenRes = selectTeamRosterParticipants(mixed)
    expect(hiddenRes.liveCount).toBe(3)
    expect(hiddenRes.deletedCount).toBe(2)
    expect(hiddenRes.hasDeleted).toBe(true)
    expect(hiddenRes.visibleParticipants.map((p) => p.botId)).toEqual(['owner', 'sub-1', 'sub-2'])
    expect(hiddenRes.deletedParticipants.map((p) => p.botId)).toEqual(['left-newest', 'left-older'])

    const shownRes = selectTeamRosterParticipants(mixed, { showDeleted: true })
    expect(shownRes.liveCount).toBe(3)
    expect(shownRes.deletedCount).toBe(2)
    expect(shownRes.hasDeleted).toBe(true)
    expect(shownRes.visibleParticipants.map((p) => p.botId)).toEqual([
      'owner',
      'sub-1',
      'sub-2',
      'left-newest',
      'left-older',
    ])

    // 4. Interleaved input normalizes live-first then left while preserving relative order in each partition
    const interleaved = Object.freeze([
      makeParticipant('left-a', 'member', 'left'),
      makeParticipant('owner', 'leader', 'idle'),
      makeParticipant('left-b', 'member', 'left'),
      makeParticipant('sub-live', 'member', 'idle'),
    ])
    const interleavedHidden = selectTeamRosterParticipants(interleaved, { showDeleted: false })
    expect(interleavedHidden.liveCount).toBe(2)
    expect(interleavedHidden.deletedCount).toBe(2)
    expect(interleavedHidden.visibleParticipants.map((p) => p.botId)).toEqual(['owner', 'sub-live'])
    const interleavedShown = selectTeamRosterParticipants(interleaved, { showDeleted: true })
    expect(interleavedShown.visibleParticipants.map((p) => p.botId)).toEqual([
      'owner',
      'sub-live',
      'left-a',
      'left-b',
    ])
    // Original input array untouched
    expect(interleaved.map((p) => p.botId)).toEqual(['left-a', 'owner', 'left-b', 'sub-live'])

    // 5. Left-only defensive case
    const leftOnly = Object.freeze([
      makeParticipant('left-1', 'member', 'left'),
      makeParticipant('left-2', 'member', 'left'),
    ])
    const leftOnlyHidden = selectTeamRosterParticipants(leftOnly)
    expect(leftOnlyHidden.liveCount).toBe(0)
    expect(leftOnlyHidden.deletedCount).toBe(2)
    expect(leftOnlyHidden.hasDeleted).toBe(true)
    expect(leftOnlyHidden.visibleParticipants).toEqual([])
    const leftOnlyShown = selectTeamRosterParticipants(leftOnly, { showDeleted: true })
    expect(leftOnlyShown.liveCount).toBe(0)
    expect(leftOnlyShown.deletedCount).toBe(2)
    expect(leftOnlyShown.visibleParticipants.map((p) => p.botId)).toEqual(['left-1', 'left-2'])
  })
})
