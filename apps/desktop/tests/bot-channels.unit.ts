/**
 * Unit tests for flat, event-sourced Bot Channels (#166):
 * - flat membership and server-side `create_bot` guard
 * - v23 -> v24 migration flattening nested sub-bot trees + seeding without chat backfill
 * - mention resolution, ambiguity with candidate bot IDs, unknown/self/fan-out rejection, rename fallback
 * - append-only channel event ordering and live `bots:channel` broadcasts
 * - symmetric same-channel messaging vs cross-channel peer messaging + communication guards
 * - durable high-water mark cursor initialization, atomic monotonic advancement, bounded pagination, no skipping
 * - catch-up across restart/compaction/idle disposal and sender cursor invariance
 * - root cascade deletion vs sub-bot deletion retaining channel history
 * - top-level-only Bots list filtering and `read_channel` tool catalog registration
 */
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  buildBotListViewModel,
  defaultBotBuiltinGroupCollapseState,
  formatChannelEventSummary,
  projectChannelMessageText,
  resolveChannelMentionFromText,
  resolveExplicitChannelMention,
  type BotChannelLiveEventPayload,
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
    personaPrompt: string
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, args: Record<string, unknown>, toolCallId?: string) => Promise<FakeToolResult>
  }) => Promise<void> | void
}) {
  const promptCalls: Array<{ sessionId: string; message: string; personaPrompt: string }> = []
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
      const sessionId = sessionOptions.sessionId ?? 'session'
      let currentPersona = sessionOptions.personaPrompt ?? ''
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
          promptCalls.push({ sessionId, message, personaPrompt: currentPersona })
          try {
            if (options.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                personaPrompt: currentPersona,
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
        setPersonaPrompt(next) {
          currentPersona = next
        },
        dispose() {},
      }
      return handle
    },
    shutdown() {},
  }

  return { backend, promptCalls }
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

    // Open with latest migrator -> runs v24.
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(24)

    // All descendants are reparented directly to bot-root.
    expect(db.getBot('bot-root')?.parentBotId).toBeNull()
    expect(db.getBot('bot-child')?.parentBotId).toBe('bot-root')
    expect(db.getBot('bot-grand')?.parentBotId).toBe('bot-root')
    expect(db.getBot('bot-great')?.parentBotId).toBe('bot-root')
    expect(db.getBot('bot-other')?.parentBotId).toBeNull()

    // Existing bot_messages transcript untouched.
    expect(db.listMessages('bot-root')).toHaveLength(1)
    expect(db.listMessages('bot-root')[0].searchText).toBe('Old chat message')

    // Channel events seeded: channel.created + bot.joined (owner) + 3 sub-bots = 5 events; zero message.posted backfill.
    const rootPage = db.listChannelEventsPage('bot-root')
    expect(rootPage.events.map((e) => [e.seq, e.type, e.actorBotId])).toEqual([
      [1, 'channel.created', 'bot-root'],
      [2, 'bot.joined', 'bot-root'],
      [3, 'bot.joined', 'bot-child'],
      [4, 'bot.joined', 'bot-grand'],
      [5, 'bot.joined', 'bot-great'],
    ])
    expect(rootPage.events.some((e) => e.type === 'message.posted')).toBe(false)

    // Every migrated member starts caught up to the channel's migrated latest seq (5), so migration events are NOT replayed as unread work.
    for (const memberId of ['bot-root', 'bot-child', 'bot-grand', 'bot-great']) {
      expect(db.getChannelCursor('bot-root', memberId)?.lastSeenSeq).toBe(5)
      const batch = db.consumeChannelEvents('bot-root', memberId)
      expect(batch.events).toEqual([])
      expect(batch.highWaterMark).toBe(5)
      expect(batch.latestSeq).toBe(5)
      expect(batch.hasMore).toBe(false)
    }

    // Other channel seeded independently (seq starts at 1 per channel).
    const otherPage = db.listChannelEventsPage('bot-other')
    expect(otherPage.events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'channel.created'],
      [2, 'bot.joined'],
    ])
    expect(db.getChannelCursor('bot-other', 'bot-other')?.lastSeenSeq).toBe(2)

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
    ).toThrow(/sub-bots cannot create/i)
  })
})

describe('Pure mention resolution, ambiguity, fan-out rejection, and rename-safe projection', () => {
  const members = [
    { id: 'bot-owner', name: 'Lead' },
    { id: 'bot-w1', name: 'Docs Worker' },
    { id: 'bot-dup1', name: 'Helper' },
    { id: 'bot-dup2', name: 'Helper' },
  ]

  it('resolves unique @<name> mentions, rejects unknown, self, ambiguous (with candidate botIds), and multi-recipient fan-out', () => {
    expect(
      resolveExplicitChannelMention({ rawMention: '@Docs Worker', senderBotId: 'bot-owner', members }),
    ).toEqual({
      ok: true,
      mention: { botId: 'bot-w1', nameAtSend: 'Docs Worker' },
    })

    // Case-insensitive match
    expect(
      resolveExplicitChannelMention({ rawMention: 'docs worker', senderBotId: 'bot-owner', members }),
    ).toEqual({
      ok: true,
      mention: { botId: 'bot-w1', nameAtSend: 'Docs Worker' },
    })

    // Ambiguous duplicate names return candidate bot IDs.
    const ambig = resolveExplicitChannelMention({ rawMention: '@Helper', senderBotId: 'bot-owner', members })
    expect(ambig.ok).toBe(false)
    if (!ambig.ok) {
      expect(ambig.code).toBe('ambiguous_mention')
      expect(ambig.candidates).toEqual([
        { botId: 'bot-dup1', name: 'Helper' },
        { botId: 'bot-dup2', name: 'Helper' },
      ])
      expect(ambig.reason).toContain('bot-dup1')
      expect(ambig.reason).toContain('bot-dup2')
    }

    // Unknown name rejected.
    const unknown = resolveExplicitChannelMention({ rawMention: '@Ghost', senderBotId: 'bot-owner', members })
    expect(unknown).toMatchObject({ ok: false, code: 'unknown_mention' })

    // Self-mention rejected.
    const self = resolveExplicitChannelMention({ rawMention: '@Lead', senderBotId: 'bot-owner', members })
    expect(self).toMatchObject({ ok: false, code: 'self_mention' })

    // Group/fan-out multi-mention rejected.
    const fanout = resolveExplicitChannelMention({
      rawMention: '@Lead @Docs Worker',
      senderBotId: 'bot-dup1',
      members,
    })
    expect(fanout).toMatchObject({ ok: false, code: 'multiple_recipients' })

    // Inline text extraction supports multi-word names, quoted names, ignores emails, and rejects multi-recipient fan-out.
    expect(
      resolveChannelMentionFromText({
        text: 'Hey @Docs Worker please check user@example.com',
        senderBotId: 'bot-owner',
        members,
      }),
    ).toEqual({
      ok: true,
      mention: { botId: 'bot-w1', nameAtSend: 'Docs Worker' },
    })

    expect(
      resolveChannelMentionFromText({
        text: '@Lead and @Docs Worker please sync',
        senderBotId: 'bot-dup1',
        members,
      }),
    ).toMatchObject({ ok: false, code: 'multiple_recipients' })
  })

  it('projects mentions to current bot names and falls back to nameAtSend when deleted without mutating events', () => {
    const mentions = [{ botId: 'bot-w1', nameAtSend: 'Docs Worker' }]
    // Renamed to "Release Scribe"
    const renamedMap = new Map<string, string>([['bot-w1', 'Release Scribe']])
    expect(projectChannelMessageText('Please @Docs Worker review this.', mentions, renamedMap)).toBe(
      'Please @Release Scribe review this.',
    )

    // Deleted bot -> falls back to nameAtSend
    const deletedMap = new Map<string, string>()
    expect(projectChannelMessageText('Please @Docs Worker review this.', mentions, deletedMap)).toBe(
      'Please @Docs Worker review this.',
    )

    // Summary formatting also projects current name / falls back to snapshot
    const ev = {
      channelId: 'bot-owner',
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
    expect(formatChannelEventSummary(ev, new Map([['bot-owner', 'Principal'], ['bot-w1', 'Release Scribe']]))).toContain(
      'Principal → @Release Scribe: Check @Release Scribe notes',
    )
    expect(formatChannelEventSummary(ev, new Map())).toContain('Lead → @Docs Worker: Check @Docs Worker notes')
  })
})

describe('Durable channel event stream, cursors, read_channel catch-up, mentions, and lifecycle', () => {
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

    // Owner starts at seq 2 (channel.created + owner bot.joined).
    expect(db.getChannelCursor('owner-1', 'owner-1')?.lastSeenSeq).toBe(2)

    // Append 5 message events before sub-bot joins (seq 3..7).
    for (let i = 1; i <= 5; i++) {
      const ev = db.appendChannelEvent({
        channelId: 'owner-1',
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
    expect(db.getChannelCursor('owner-1', 'sub-1')?.lastSeenSeq).toBe(8)
    expect(db.consumeChannelEvents('owner-1', 'sub-1').events).toEqual([])

    // Append 3 more events after sub-1 joined (seq 9, 10, 11).
    for (let i = 1; i <= 3; i++) {
      db.appendChannelEvent({
        channelId: 'owner-1',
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
    const page1 = db.consumeChannelEvents('owner-1', 'sub-1', { limit: 2, now: 3000 })
    expect(page1.events.map((e) => e.seq)).toEqual([9, 10])
    expect(page1.previousHighWaterMark).toBe(8)
    expect(page1.highWaterMark).toBe(10)
    expect(page1.latestSeq).toBe(11)
    expect(page1.hasMore).toBe(true)
    expect(db.getChannelCursor('owner-1', 'sub-1')?.lastSeenSeq).toBe(10)

    // Next batch reads seq 11 -> advances cursor to 11, hasMore = false.
    const page2 = db.consumeChannelEvents('owner-1', 'sub-1', { limit: 2, now: 3100 })
    expect(page2.events.map((e) => e.seq)).toEqual([11])
    expect(page2.previousHighWaterMark).toBe(10)
    expect(page2.highWaterMark).toBe(11)
    expect(page2.latestSeq).toBe(11)
    expect(page2.hasMore).toBe(false)

    // Calling setChannelCursor with a lower seq must never move the cursor backward.
    expect(db.setChannelCursor('owner-1', 'sub-1', 3, 3200).lastSeenSeq).toBe(11)

    // Subsequent read returns empty without changing highWaterMark.
    const page3 = db.consumeChannelEvents('owner-1', 'sub-1', { limit: 10, now: 3300 })
    expect(page3.events).toEqual([])
    expect(page3.highWaterMark).toBe(11)
    expect(page3.hasMore).toBe(false)
  })

  it('delivers @mention & symmetric sibling messages with wake-up seq metadata, preserves sender cursor, survives restart/compaction, and emits live channel events', async () => {
    const dir = await makeTempDir()
    const bus = createEventBus()
    const liveChannelEvents: BotChannelLiveEventPayload[] = []
    bus.subscribe('bot.channel', (payload) => {
      liveChannelEvents.push(payload)
    })

    const toolResults: Record<string, FakeToolResult> = {}
    const receivedPrompts: Array<{ sessionId: string; message: string; personaPrompt: string }> = []
    let ownerId = ''
    let workerAId = ''
    let workerBId = ''
    let peerRootId = ''

    const makeBackend = () =>
      createFakeChannelBackend({
        onPrompt: async ({ sessionId, message, personaPrompt, emit, callTool }) => {
          receivedPrompts.push({ sessionId, message, personaPrompt })
          if (message === 'MENTION_WORKER_A') {
            toolResults.mentionA = await callTool('message_bot', {
              mention: '@Worker A',
              text: 'Please analyze module X',
            })
            // Try invalid self-mention and unknown mention -> must NOT append channel events.
            toolResults.selfMention = await callTool('message_bot', {
              mention: '@Coordinator',
              text: 'Talking to myself',
            })
            toolResults.unknownMention = await callTool('message_bot', {
              mention: '@Nobody',
              text: 'Hello?',
            })
            // Cross-channel top-level peer message -> accepted, NOT in family channel stream.
            toolResults.peerMsg = await callTool('message_bot', {
              botId: peerRootId,
              text: 'Cross-channel ping',
            })
          } else if (sessionId === workerAId && message.includes('Please analyze module X')) {
            toolResults.workerACatchUp = await callTool('read_channel', {})
            // Sibling-to-sibling mention inside same flat channel!
            toolResults.siblingMsg = await callTool('message_bot', {
              mention: '@Worker B',
              text: 'Cross-check module X results',
            })
            // Sub-bot trying to create sub-bot -> rejected server-side!
            toolResults.subCreate = await callTool('create_bot', {
              name: 'Illegal Nested',
              about: 'Should fail.',
            })
            // Sub-bot trying to stop sibling -> rejected server-side (owner-only)!
            toolResults.subStop = await callTool('stop_bot', { botId: workerBId })
            // Sub-bot inspecting sibling -> allowed!
            toolResults.subStatus = await callTool('bot_status', { botId: workerBId })
          } else if (sessionId === workerBId && message.includes('Cross-check module X results')) {
            toolResults.workerBCatchUp = await callTool('read_channel', { limit: 10 })
          } else if (message === 'READ_AFTER_RESTART') {
            toolResults.afterRestartRead = await callTool('read_channel', {})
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

    // Verify read_channel registered in tool catalog with expected category and auditing behavior.
    const readChannelEntry = sharedCatalog.get('read_channel')
    expect(readChannelEntry).toMatchObject({
      category: 'communication',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
    })

    const owner = await mgr1.api.create({ name: 'Coordinator', about: 'Lead.' })
    const peer = await mgr1.api.create({ name: 'Other Lead', about: 'Other channel.' })
    const workerA = await mgr1.api.create({ name: 'Worker A', about: 'Analyst.', parentBotId: owner.id })
    const workerB = await mgr1.api.create({ name: 'Worker B', about: 'Reviewer.', parentBotId: owner.id })
    ownerId = owner.id
    workerAId = workerA.id
    workerBId = workerB.id
    peerRootId = peer.id

    // Trigger @mention from owner -> Worker A -> sibling @mention Worker B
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
    expect(toolResults.subCreate.text).toMatch(/sub-bots cannot create/i)
    expect(toolResults.subStop.isError).toBe(true)
    expect(toolResults.subStatus.isError).toBe(false)

    // Verify mention wake-up prompt included channel/seq metadata and read_channel instruction.
    const workerAWake = receivedPrompts.find(
      (p) => p.sessionId === workerAId && p.message.includes('Please analyze module X'),
    )
    expect(workerAWake?.message).toContain(`channel: ${ownerId}`)
    expect(workerAWake?.message).toContain('read_channel')
    expect(workerAWake?.personaPrompt).toContain('read_channel')

    // Verify Worker A's catch-up saw the message.posted event targeting it.
    expect(toolResults.workerACatchUp.isError).toBe(false)
    expect(toolResults.workerACatchUp.text).toContain('Please analyze module X')

    // Verify Worker B's catch-up saw the sibling mention from Worker A.
    expect(toolResults.workerBCatchUp.isError).toBe(false)
    expect(toolResults.workerBCatchUp.text).toContain('Cross-check module X results')

    // Verify cross-channel peer message did NOT appear in owner's channel stream.
    const channelBeforeRestart = await mgr1.api.getChannel(owner.id)
    expect(channelBeforeRestart.events.some((e) => e.type === 'message.posted' && e.payload.text === 'Cross-channel ping')).toBe(
      false,
    )
    // Verify rejected self/unknown mentions did NOT emit channel events.
    expect(channelBeforeRestart.events.some((e) => e.type === 'message.posted' && e.payload.text === 'Talking to myself')).toBe(
      false,
    )
    expect(channelBeforeRestart.events.some((e) => e.type === 'message.posted' && e.payload.text === 'Hello?')).toBe(
      false,
    )
    // Verify bot.turn.settled events were appended when Worker A & Worker B settled.
    expect(channelBeforeRestart.events.some((e) => e.type === 'bot.turn.settled')).toBe(true)
    // Verify live event bus published bots:channel events.
    expect(liveChannelEvents.some((ev) => ev.channelId === owner.id && ev.event.type === 'message.posted')).toBe(true)

    // Sender cursor behavior: posting did NOT advance owner's cursor (owner never called read_channel yet -> still at 2!).
    const ownerParticipant = channelBeforeRestart.participants.find((p) => p.botId === owner.id)
    expect(ownerParticipant?.highWaterMark).toBe(2)

    // Rename Worker A -> appends bot.renamed without rewriting historical message.posted event!
    await mgr1.api.update(workerA.id, { name: 'Analyst Prime' })
    const afterRename = await mgr1.api.getChannel(owner.id)
    const renamedEv = afterRename.events.find((e) => e.type === 'bot.renamed')
    expect(renamedEv).toMatchObject({
      type: 'bot.renamed',
      payload: { botId: workerA.id, previousName: 'Worker A', newName: 'Analyst Prime' },
    })
    const historicalPost = afterRename.events.find(
      (e) => e.type === 'message.posted' && e.payload.text === 'Please analyze module X',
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
    // Projected read_channel text uses the renamed current name "Analyst Prime"!
    expect(toolResults.afterRestartRead.text).toContain('Analyst Prime')
  })

  it('handles sub-bot deletion retaining channel history with bot.left, and root cascade deletion wiping sub-bots, homes, events, and cursors', async () => {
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

    // Delete individual sub-bot subA: home/transcript/cursor removed, bot.left appended, channel history retained.
    await mgr.api.delete(subA.id)
    expect(existsSync(subA.homeDir)).toBe(false)
    expect(existsSync(subB.homeDir)).toBe(true)

    const channelAfterSubDelete = await mgr.api.getChannel(owner.id)
    expect(channelAfterSubDelete.events.some((e) => e.type === 'bot.left' && e.payload.botId === subA.id)).toBe(true)
    const leftParticipant = channelAfterSubDelete.participants.find((p) => p.botId === subA.id)
    expect(leftParticipant).toMatchObject({
      botId: subA.id,
      name: 'Sub Alpha',
      status: 'left',
      highWaterMark: null,
    })
    // Cursor for deleted sub-bot was cascade-removed.
    const db = mgr.getDb()!
    expect(db.getChannelCursor(owner.id, subA.id)).toBeNull()

    // Delete root owner: cascades deletion of subB (home + DB row), channel events, and cursors.
    await mgr.api.delete(owner.id)
    expect(existsSync(owner.homeDir)).toBe(false)
    expect(existsSync(subB.homeDir)).toBe(false)
    expect(db.getBot(owner.id)).toBeNull()
    expect(db.getBot(subB.id)).toBeNull()
    expect(db.listChannelEventsPage(owner.id).events).toEqual([])
    expect(db.listChannelCursors(owner.id)).toEqual([])
  })

  it('filters sub-bots out of buildBotListViewModel (flat list, sections, counts, order, and pinning)', () => {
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

    // Even when a sub-bot has pinned: true or newer lastMessageAt, it is excluded from flat list and all sections.
    const flat = buildBotListViewModel([root2, sub1, sub2], [], defaultBotBuiltinGroupCollapseState())
    expect(flat.isFlat).toBe(true)
    expect(flat.flatBots.map((b) => b.id)).toEqual(['r2'])

    const grouped = buildBotListViewModel([root1, root2, sub1, sub2], [], defaultBotBuiltinGroupCollapseState())
    expect(grouped.isFlat).toBe(false)
    expect(grouped.sections.flatMap((s) => s.rows.map((r) => r.bot.id))).toEqual(['r1', 'r2'])
    expect(grouped.sections[0].totalBotCount).toBe(1)
    expect(grouped.sections[0].unreadCount).toBe(1)
    expect(grouped.sections[0].hasBusy).toBe(false)
  })

  it('exempts read_channel from communicationLimits (depth >= maxDepth and budgetRemaining === 0) while still blocking message_bot', () => {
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
      notifyUser: async () => ({
        ok: true,
        notificationId: 'n1',
        botId: 'root-1',
        botName: 'Root',
        at: 1000,
      }),
      readChannel: async () => ({
        ok: true as const,
        channelId: 'root-1',
        events: [],
        previousHighWaterMark: 0,
        highWaterMark: 0,
        latestSeq: 0,
        hasMore: false,
      }),
    })

    const readEntry = registry.get('read_channel')
    const msgEntry = registry.get('message_bot')

    const atMaxDepth = evaluateRegisteredBotToolPolicy(readEntry, 'read_channel', { limit: 20 }, {
      botId: 'sub-1',
      communicationLimits: { depth: 5, maxDepth: 5, budgetRemaining: 10 },
    })
    expect(atMaxDepth.decision).toBe('allow')

    const exhaustedBudget = evaluateRegisteredBotToolPolicy(readEntry, 'read_channel', { limit: 20 }, {
      botId: 'sub-1',
      communicationLimits: { depth: 0, maxDepth: 5, budgetRemaining: 0 },
    })
    expect(exhaustedBudget.decision).toBe('allow')

    const bothExhausted = evaluateRegisteredBotToolPolicy(readEntry, 'read_channel', {}, {
      botId: 'sub-1',
      communicationLimits: { depth: 6, maxDepth: 5, budgetRemaining: 0 },
    })
    expect(bothExhausted.decision).toBe('allow')

    // Outbound message_bot remains subject to communicationLimits.
    const msgBlockedDepth = evaluateRegisteredBotToolPolicy(msgEntry, 'message_bot', { botId: 'root-1', text: 'hi' }, {
      botId: 'sub-1',
      communicationLimits: { depth: 5, maxDepth: 5, budgetRemaining: 10 },
    })
    expect(msgBlockedDepth.decision).toBe('block')

    const msgBlockedBudget = evaluateRegisteredBotToolPolicy(msgEntry, 'message_bot', { botId: 'root-1', text: 'hi' }, {
      botId: 'sub-1',
      communicationLimits: { depth: 0, maxDepth: 5, budgetRemaining: 0 },
    })
    expect(msgBlockedBudget.decision).toBe('block')
  })
})
