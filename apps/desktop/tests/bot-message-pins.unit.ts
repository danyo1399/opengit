import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentModelInfo, AgentTranscriptItem } from '../src/shared/agentChat'
import { defaultBotSettings, formatPinAttributionLabel, type BotMessagePin } from '../src/shared/bots'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { BotToolRegistry, defaultBotProfileIdentity, type BotToolContext } from '../src/main/botToolRegistry'
import { registerRetrievalBotTools } from '../src/main/botTools'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { attachRendererBridge, createEventBus } from '../src/main/events'

vi.mock('@renderer/api/client', () => ({
  api: {
    app: {
      openExternal: vi.fn(),
      openPath: vi.fn(),
      readImage: vi.fn(),
      showItemInFolder: vi.fn(),
    },
    bots: {
      listPinnedMessages: vi.fn(),
      setMessagePinned: vi.fn(),
      searchMessages: vi.fn(),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  useAppEvent: vi.fn(),
}))

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-pins-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearActivity('bot')
  clearActivity('application')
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

function makeFakeBackend(options?: {
  onPrompt?: (
    text: string,
    emit: (event: AgentChatSessionEvent) => void,
    session: CreateChatSessionOptions,
  ) => Promise<void> | void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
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
    shutdown() {},
    async createChatSession(sessionOpts) {
      createdSessions.push(sessionOpts)
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const fn of listeners) fn(event)
      }
      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
        },
        get reasoningEffort() {
          return 'medium' as const
        },
        get isStreaming() {
          return false
        },
        get sessionFile() {
          return sessionOpts.sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async steer() {},
        async prompt(text) {
          if (options?.onPrompt) {
            await options.onPrompt(text, emit, sessionOpts)
            return
          }
          emit({ type: 'text', delta: `Echo: ${text}` })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        },
        async abort() {
          emit({ type: 'settled', aborted: true })
        },
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        async compact() {
          return { summary: 'Compacted summary', tokensBefore: 5000 }
        },
        dispose() {
          listeners.clear()
        },
      }
      return handle
    },
  }
  return { backend, createdSessions }
}

function seedBot(db: ReturnType<typeof openBotsDb>, id: string, name: string, at = 1_700_000_000_000): void {
  db.insertBot({
    id,
    name,
    parentBotId: null,
    createdAt: at,
    updatedAt: at,
    about: `${name} about`,
    model: null,
    reasoningEffort: null,
    settings: defaultBotSettings(),
    piSessionFile: null,
    greeted: false,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
  })
}

describe('botsDb message pinning (schema v14)', () => {
  it('migrates v13 bots.sqlite to v14 creating bot_message_pins + index, preserves payload, and cascades on message and bot delete', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a v13 database first.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 13) })
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread)
         VALUES (?, ?, ?, ?, ?, 0, 0)`,
      )
      .run('bot-mig', 'Migrated Bot', 1000, 1000, 'Profile')
    const originalPayload = JSON.stringify({ kind: 'user', text: 'Pre-migration message', at: 1100 })
    const inserted = raw
      .prepare(
        `INSERT INTO bot_messages (bot_id, role, kind, tool_name, payload, search_text, at)
         VALUES (?, 'user', 'text', NULL, ?, ?, ?)`,
      )
      .run('bot-mig', originalPayload, 'Pre-migration message', 1100)
    const msgId = Number(inserted.lastInsertRowid)
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())

    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(41)

    // Pinning leaves bot_messages.payload completely untouched.
    const res = db.pinMessage('bot-mig', msgId, { kind: 'user' }, 2000)
    expect(res.alreadyPinned).toBe(false)
    expect(res.pin).toMatchObject({
      messageId: msgId,
      botId: 'bot-mig',
      role: 'user',
      kind: 'text',
      at: 1100,
      pinnedAt: 2000,
      pinnedBy: { kind: 'user' },
      excerpt: 'Pre-migration message',
    })
    expect(db.listMessages('bot-mig')[0].payload).toBe(originalPayload)

    // Check table + index exist and ON DELETE CASCADE works on both message delete and bot delete.
    const check = openSqliteConnection(dbPath)
    closeables.push(() => check.close())
    configureSqliteConnection(check)
    expect(
      check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_message_pins'").get(),
    ).toBeTruthy()
    expect(
      check.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_bot_message_pins_bot'").get(),
    ).toBeTruthy()

    // Insert a second message, pin it, and delete that message directly -> pin cascades.
    const msg2 = db.insertMessage('bot-mig', { kind: 'assistant', text: 'Second message', thinking: '', streaming: false }, 1200)
    db.pinMessage('bot-mig', msg2, { kind: 'user' }, 2100)
    expect(db.listPinnedMessages('bot-mig')).toHaveLength(2)

    check.prepare('DELETE FROM bot_messages WHERE id = ?').run(msg2)
    expect(db.getMessagePin('bot-mig', msg2)).toBeNull()
    expect(db.listPinnedMessages('bot-mig')).toHaveLength(1)

    // Deleting the bot cascades all remaining pins.
    expect(db.deleteBot('bot-mig')).toBe(true)
    const remaining = check.prepare('SELECT COUNT(*) AS count FROM bot_message_pins').get()
    expect(Number(remaining?.count ?? -1)).toBe(0)
  })

  it('validates eligibility, enforces idempotency without ownership stealing, resolves live/snapshot attribution, and guards user pins on unpin', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    seedBot(db, 'bot-a', 'Alpha')
    seedBot(db, 'bot-b', 'Beta')

    const mUser = db.insertMessage('bot-a', { kind: 'user', text: 'Important deployment checklist' }, 1000)
    const mBotOrigin = db.insertMessage(
      'bot-a',
      { kind: 'user', text: 'Heads up from Beta', origin: { kind: 'bot', botId: 'bot-b', botName: 'Beta' } },
      1100,
    )
    const mAssistant = db.insertMessage(
      'bot-a',
      { kind: 'assistant', text: 'Always run migrations before restart.', thinking: 'internal thoughts', streaming: false },
      1200,
    )
    const mSystem = db.insertMessage(
      'bot-a',
      { kind: 'user', text: 'Child settled', origin: { kind: 'system', source: 'sub-bot-settle', label: 'Sub-bot' } },
      1300,
    )
    const mThinking = db.insertMessage('bot-a', { kind: 'assistant', text: '', thinking: 'only thoughts', streaming: false }, 1400)
    const mTool = db.insertMessage(
      'bot-a',
      { kind: 'tool', id: 't1', name: 'bash', summary: 'ls', status: 'done', output: 'ok' },
      1500,
    )
    const mApproval = db.insertMessage(
      'bot-a',
      { kind: 'approval', requestId: 'r1', tool: 'bash', summary: 'rm', answer: 'denied' },
      1600,
    )
    const mNotice = db.insertMessage('bot-a', { kind: 'notice', text: 'Compaction completed.', tone: 'info' }, 1700)
    const mOtherBot = db.insertMessage('bot-b', { kind: 'user', text: 'Private to Beta' }, 1800)

    // Ineligible messages rejected with clear reasons.
    expect(() => db.pinMessage('bot-a', mSystem, { kind: 'user' })).toThrow(/system messages are not pinnable/i)
    expect(() => db.pinMessage('bot-a', mThinking, { kind: 'user' })).toThrow(/thinking-only messages are not pinnable/i)
    expect(() => db.pinMessage('bot-a', mTool, { kind: 'user' })).toThrow(/only user and assistant text messages/i)
    expect(() => db.pinMessage('bot-a', mApproval, { kind: 'user' })).toThrow(/system messages are not pinnable/i)
    expect(() => db.pinMessage('bot-a', mNotice, { kind: 'user' })).toThrow(/system messages are not pinnable/i)
    expect(() => db.pinMessage('bot-a', mOtherBot, { kind: 'user' })).toThrow(/was not found/i)
    expect(() => db.pinMessage('bot-a', 999999, { kind: 'user' })).toThrow(/was not found/i)
    expect(() => db.pinMessage('bot-a', 0, { kind: 'user' })).toThrow(/valid positive numeric/i)

    // Eligible messages succeed.
    const p1 = db.pinMessage('bot-a', mUser, { kind: 'user' }, 5000)
    expect(p1.alreadyPinned).toBe(false)
    expect(p1.pin.pinnedBy).toEqual({ kind: 'user' })

    // Idempotency: bot attempting to re-pin user-pinned message leaves original pinner & pinnedAt intact.
    const p1Dup = db.pinMessage('bot-a', mUser, { kind: 'bot', botId: 'bot-a', name: 'Alpha' }, 9000)
    expect(p1Dup.alreadyPinned).toBe(true)
    expect(p1Dup.pin.pinnedBy).toEqual({ kind: 'user' })
    expect(p1Dup.pin.pinnedAt).toBe(5000)

    // Bot pins assistant message & another bot pins bot-origin message.
    const p2 = db.pinMessage('bot-a', mAssistant, { kind: 'bot', botId: 'bot-a', name: 'Alpha' }, 6000)
    expect(p2.alreadyPinned).toBe(false)
    expect(p2.pin.pinnedBy).toEqual({ kind: 'bot', botId: 'bot-a', name: 'Alpha' })

    const p3 = db.pinMessage('bot-a', mBotOrigin, { kind: 'bot', botId: 'bot-b', name: 'Beta' }, 7000)
    expect(p3.alreadyPinned).toBe(false)
    expect(p3.pin.pinnedBy).toEqual({ kind: 'bot', botId: 'bot-b', name: 'Beta' })

    // Ordering: newest pinned_at first.
    const list = db.listPinnedMessages('bot-a')
    expect(list.map((p) => p.messageId)).toEqual([mBotOrigin, mAssistant, mUser])
    expect(db.listPinnedMessages('bot-a', { limit: 2 }).map((p) => p.messageId)).toEqual([mBotOrigin, mAssistant])

    // Live rename resolution: renaming bot-a reflects on read.
    db.updateBot('bot-a', { name: 'Alpha Prime', updatedAt: 7500 })
    expect(db.getMessagePin('bot-a', mAssistant)?.pinnedBy).toEqual({
      kind: 'bot',
      botId: 'bot-a',
      name: 'Alpha Prime',
    })

    // Deleted pinner bot falls back to stored snapshot name.
    db.deleteBot('bot-b')
    expect(db.getMessagePin('bot-a', mBotOrigin)?.pinnedBy).toEqual({
      kind: 'bot',
      botId: 'bot-b',
      name: 'Beta',
    })

    // Unpin guard: user pin refused without flag; no mutation occurs.
    const refused = db.unpinMessage('bot-a', mUser)
    expect(refused).toMatchObject({
      removed: false,
      reason: 'user_pin_protected',
      pin: { messageId: mUser, pinnedBy: { kind: 'user' } },
    })
    expect(db.getMessagePin('bot-a', mUser)).not.toBeNull()

    // Bot pins (both own and another bot's) unpin without flag.
    expect(db.unpinMessage('bot-a', mBotOrigin)).toMatchObject({ removed: true, pin: { messageId: mBotOrigin } })
    expect(db.unpinMessage('bot-a', mAssistant)).toMatchObject({ removed: true, pin: { messageId: mAssistant } })
    expect(db.getMessagePin('bot-a', mAssistant)).toBeNull()

    // Explicit unpinUserPin: true removes user pin.
    expect(db.unpinMessage('bot-a', mUser, { unpinUserPin: true })).toMatchObject({
      removed: true,
      pin: { messageId: mUser, pinnedBy: { kind: 'user' } },
    })
    expect(db.listPinnedMessages('bot-a')).toEqual([])

    // Unpinning a non-pinned message reports not_pinned.
    expect(db.unpinMessage('bot-a', mUser)).toEqual({ removed: false, reason: 'not_pinned' })

    // Full message content still readable via readMessage.
    expect(db.readMessage('bot-a', mAssistant)?.text).toBe('Always run migrations before restart.')
  })
})

describe('bot pin tools (list_pinned_messages, pin_message, unpin_message)', () => {
  it('enforces contracts, attribution, idempotency, user-pin guard, audit logging, cross-bot isolation, and broadcast callback', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    seedBot(db, 'bot-one', 'OneBot')
    seedBot(db, 'bot-two', 'TwoBot')

    const mUser = db.insertMessage('bot-one', { kind: 'user', text: 'Target release tag is v2.4.0' }, 1000)
    const mAsst = db.insertMessage('bot-one', { kind: 'assistant', text: 'Release checklist confirmed.', thinking: '', streaming: false }, 2000)
    const mNotice = db.insertMessage('bot-one', { kind: 'notice', text: 'Compaction completed.', tone: 'info' }, 3000)
    const mTwo = db.insertMessage('bot-two', { kind: 'user', text: 'Bot two secret message' }, 4000)

    const broadcastCalls: string[] = []
    const registry = new BotToolRegistry()
    registerRetrievalBotTools(registry, {
      getDb: () => db,
      onPinsChanged: (botId) => {
        broadcastCalls.push(botId)
      },
    })

    // Metadata & policy checks.
    expect(registry.get('list_pinned_messages')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
    })
    expect(registry.get('pin_message')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      readOnlySafe: false,
      mutating: true,
    })
    expect(registry.get('unpin_message')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      readOnlySafe: false,
      mutating: true,
    })
    const listToolEntry = registry.get('list_pinned_messages')
    const pinToolEntry = registry.get('pin_message')
    const unpinToolEntry = registry.get('unpin_message')
    expect(listToolEntry?.kind).toBe('custom')
    if (listToolEntry?.kind === 'custom') {
      expect(listToolEntry.tool.description).toContain('bot_read_message')
      expect(listToolEntry.tool.description).toContain('pinnedBy')
      expect(listToolEntry.tool.summarize?.({ limit: 10 })).toBe('limit 10')
    }
    if (pinToolEntry?.kind === 'custom') {
      expect(pinToolEntry.tool.summarize?.({ messageId: 42 })).toBe('#42')
    }
    if (unpinToolEntry?.kind === 'custom') {
      expect(unpinToolEntry.tool.summarize?.({ messageId: 42 })).toBe('#42')
    }

    const ctxOne: BotToolContext = {
      botId: 'bot-one',
      botName: 'OneBot',
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }

    // Empty list initially (read-only: zero audit entries).
    const emptyRes = await registry.executeTool('list_pinned_messages', {}, ctxOne)
    expect(emptyRes.isError).toBeFalsy()
    expect(emptyRes.details).toEqual({ count: 0, pins: [] })
    expect(activityLog('bot', 'bot-one')).toHaveLength(0)

    // User pins mUser first via DB.
    db.pinMessage('bot-one', mUser, { kind: 'user' }, 5000)

    // Bot pins mAsst via pin_message -> records bot attribution, fires callback, writes audit entry.
    const pinAsst = await registry.executeTool('pin_message', { messageId: mAsst }, ctxOne)
    expect(pinAsst.isError).toBeFalsy()
    expect(pinAsst.details).toMatchObject({
      pinned: true,
      alreadyPinned: false,
      pinnedBy: { kind: 'bot', botId: 'bot-one', name: 'OneBot' },
    })
    expect(broadcastCalls).toEqual(['bot-one'])
    expect(activityLog('bot', 'bot-one').some((e) => e.detail.includes(`Pinned message #${mAsst}`))).toBe(true)

    // Idempotent pin_message on user-pinned mUser preserves user attribution and does NOT re-broadcast.
    const dupPin = await registry.executeTool('pin_message', { messageId: mUser }, ctxOne)
    expect(dupPin.isError).toBeFalsy()
    expect(dupPin.details).toMatchObject({
      pinned: true,
      alreadyPinned: true,
      pinnedBy: { kind: 'user' },
    })
    expect(broadcastCalls).toEqual(['bot-one'])

    // Eligibility and cross-bot isolation errors.
    const badNotice = await registry.executeTool('pin_message', { messageId: mNotice }, ctxOne)
    expect(badNotice.isError).toBe(true)
    const crossBot = await registry.executeTool('pin_message', { messageId: mTwo }, ctxOne)
    expect(crossBot.isError).toBe(true)

    // list_pinned_messages returns both with attribution, excerpts, and respects limit.
    const listAll = await registry.executeTool('list_pinned_messages', {}, ctxOne)
    expect(listAll.text).toContain('bot "OneBot" (bot-one)')
    expect(listAll.text).toContain('by user')
    expect((listAll.details as { count: number; pins: BotMessagePin[] }).count).toBe(2)

    const listOne = await registry.executeTool('list_pinned_messages', { limit: 1 }, ctxOne)
    expect((listOne.details as { count: number; pins: BotMessagePin[] }).count).toBe(1)

    // unpin_message refuses user-pinned message without unpinUserPin: true; no mutation, no broadcast.
    const refusedUnpin = await registry.executeTool('unpin_message', { messageId: mUser }, ctxOne)
    expect(refusedUnpin.isError).toBe(true)
    expect(refusedUnpin.text).toContain('unpinUserPin: true')
    expect(refusedUnpin.details).toMatchObject({ removed: false, reason: 'user_pin_protected' })
    expect(db.getMessagePin('bot-one', mUser)).not.toBeNull()
    expect(broadcastCalls).toEqual(['bot-one'])

    // unpin_message unpins bot-pinned message normally and fires broadcast.
    const unpinBotPin = await registry.executeTool('unpin_message', { messageId: mAsst }, ctxOne)
    expect(unpinBotPin.isError).toBeFalsy()
    expect(unpinBotPin.details).toMatchObject({ removed: true })
    expect(broadcastCalls).toEqual(['bot-one', 'bot-one'])

    // unpin_message succeeds on user pin when explicit unpinUserPin: true is passed.
    const forcedUnpin = await registry.executeTool('unpin_message', { messageId: mUser, unpinUserPin: true }, ctxOne)
    expect(forcedUnpin.isError).toBeFalsy()
    expect(forcedUnpin.details).toMatchObject({ removed: true, pinnedBy: { kind: 'user' } })
    expect(broadcastCalls).toEqual(['bot-one', 'bot-one', 'bot-one'])
    expect(db.listPinnedMessages('bot-one')).toEqual([])

    // Cross-bot unpin cannot affect bot-two.
    db.pinMessage('bot-two', mTwo, { kind: 'bot', botId: 'bot-two', name: 'TwoBot' }, 6000)
    const crossUnpin = await registry.executeTool('unpin_message', { messageId: mTwo }, ctxOne)
    expect(crossUnpin.isError).toBe(true)
    expect(db.getMessagePin('bot-two', mTwo)).not.toBeNull()
  })
})

describe('BotsApi pinning, bots:pins bridge, and visible-only in-chat search', () => {
  it('hydrates pins on open, broadcasts bots:pins through event bus bridge, and restricts searchMessages to visible user/assistant text including pre-compaction history', async () => {
    const dataDir = await makeTempDir()
    const eventBus = createEventBus({ scheduler: { schedule: (fn) => fn() } })
    closeables.push(() => eventBus.dispose())
    const bridgedEvents: Array<{ event: string; payload: unknown }> = []
    const detach = attachRendererBridge(eventBus, (event, payload) => {
      bridgedEvents.push({ event, payload })
    })
    closeables.push(detach)

    const fake = makeFakeBackend({
      onPrompt(text, emit) {
        emit({ type: 'thinking', delta: 'SECRET_THINKING_TOKEN' })
        emit({ type: 'tool_start', id: 'tool-1', name: 'bash', summary: 'TOOL_SUMMARY_TOKEN' })
        emit({ type: 'tool_end', id: 'tool-1', output: 'TOOL_OUTPUT_TOKEN', isError: false })
        emit({ type: 'text', delta: `Assistant response for ${text}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      eventBus,
    })
    closeables.push(() => manager.shutdown())

    const botA = await manager.api.create({ name: 'Searcher', about: 'Helpful' })
    const botB = await manager.api.create({ name: 'Other', about: 'Separate' })

    const waitSettled = (targetBotId: string) =>
      new Promise<void>((resolve) => {
        const unsub = eventBus.subscribe('bot.event', (payload) => {
          if (payload.botId === targetBotId && payload.event.type === 'settled') {
            unsub()
            resolve()
          }
        })
      })

    const settled1 = waitSettled(botA.id)
    await manager.api.prompt(botA.id, 'PRECOMPACT_ALPHA discussion about sqlite')
    await settled1

    const settledOther = waitSettled(botB.id)
    await manager.api.prompt(botB.id, 'PRECOMPACT_ALPHA only in bot B')
    await settledOther

    // Compact botA to verify pre-compaction messages remain searchable and pinnable.
    await manager.api.compact(botA.id, 'Keep sqlite details')

    // Insert a system-origin message directly in SQLite to ensure search excludes it.
    const directDb = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => directDb.close())
    directDb.insertMessage(
      botA.id,
      { kind: 'user', text: 'SYSTEM_ORIGIN_TOKEN notification', origin: { kind: 'system', source: 'sub-bot-settle', label: 'Child' } },
      Date.now(),
    )

    const detailBefore = await manager.api.open(botA.id)
    expect(detailBefore.pins).toBeUndefined()
    expect(detailBefore.counts?.pins).toBe(0)
    expect(detailBefore.latestPin).toBeNull()
    const userMsg = detailBefore.transcript.items.find(
      (i): i is Extract<AgentTranscriptItem, { kind: 'user' }> =>
        i.kind === 'user' && i.text.includes('PRECOMPACT_ALPHA'),
    )
    const asstMsg = detailBefore.transcript.items.find(
      (i): i is Extract<AgentTranscriptItem, { kind: 'assistant' }> =>
        i.kind === 'assistant' && i.text.includes('PRECOMPACT_ALPHA'),
    )
    expect(userMsg?.id).toBeTruthy()
    expect(asstMsg?.id).toBeTruthy()

    // Search matches pre-compaction user + assistant text, excludes thinking/tool/system/notice/other-bot.
    const hits = await manager.api.searchMessages(botA.id, { query: 'PRECOMPACT_ALPHA' })
    expect(hits.map((h) => h.id).sort((a, b) => a - b)).toEqual([Number(userMsg!.id), Number(asstMsg!.id)])
    expect(hits.every((h) => (h.role === 'user' || h.role === 'assistant') && h.kind === 'text')).toBe(true)

    expect(await manager.api.searchMessages(botA.id, { query: 'SECRET_THINKING_TOKEN' })).toEqual([])
    expect(await manager.api.searchMessages(botA.id, { query: 'TOOL_SUMMARY_TOKEN' })).toEqual([])
    expect(await manager.api.searchMessages(botA.id, { query: 'SYSTEM_ORIGIN_TOKEN' })).toEqual([])
    expect(await manager.api.searchMessages(botA.id, { query: 'Compacted' })).toEqual([])
    expect(await manager.api.searchMessages(botA.id, { query: '   ' })).toEqual([])

    // Pin via UI IPC -> updates pins, hydrates on open, broadcasts bots:pins through bridge.
    const pinned = await manager.api.setMessagePinned(botA.id, Number(asstMsg!.id), true)
    expect(pinned).toHaveLength(1)
    expect(pinned[0]).toMatchObject({
      messageId: Number(asstMsg!.id),
      pinnedBy: { kind: 'user' },
    })
    expect(bridgedEvents.some((e) => e.event === 'bots:pins')).toBe(true)

    const reopened = await manager.api.open(botA.id)
    expect(reopened.pins).toBeUndefined()
    expect(reopened.counts?.pins).toBe(1)
    expect(reopened.latestPin?.messageId).toBe(Number(asstMsg!.id))
    expect(reopened.referencedPins).toHaveLength(1)
    expect(await manager.api.listPinnedMessages(botA.id)).toHaveLength(1)

    // UI unpin always allowed even on user pins.
    const afterUnpin = await manager.api.setMessagePinned(botA.id, Number(asstMsg!.id), false)
    expect(afterUnpin).toEqual([])
  })
})

describe('BotsPane UI pinning & search helpers', () => {
  it('highlights search terms case-insensitively without mangling literal brackets', async () => {
    const { highlightSearchExcerpt } = await import('@renderer/components/bots/BotsPane')
    const segments = highlightSearchExcerpt('Check [docs] for SQLite WAL mode', 'sqlite wal')
    expect(segments.filter((s) => s.match).map((s) => s.text)).toEqual(['SQLite', 'WAL'])
    expect(segments.map((s) => s.text).join('')).toBe('Check [docs] for SQLite WAL mode')
  })

  it('renders pin button + attribution indicator for persisted text bubbles and omits them for streaming or system items', async () => {
    const { BotBubbleItem } = await import('@renderer/components/bots/BotsPane')
    const baseProps = {
      showThinking: false,
      botId: 'bot-ui',
      botName: 'Helper',
      botHomeDir: '/tmp/bot-ui',
      onQuote: vi.fn(),
      onJumpToMessage: vi.fn(),
      onAnswerApproval: vi.fn().mockResolvedValue(undefined),
      onPreviewImage: vi.fn(),
      onOpenFile: vi.fn(),
      onTogglePin: vi.fn(),
      highlighted: false,
    }

    const userPin: BotMessagePin = {
      messageId: 7,
      botId: 'bot-ui',
      role: 'assistant',
      kind: 'text',
      at: 1000,
      pinnedAt: 2000,
      pinnedBy: { kind: 'bot', botId: 'bot-ui', name: 'Helper' },
      excerpt: 'Pinned answer',
    }
    expect(formatPinAttributionLabel({ kind: 'user' })).toBe('Pinned by You')
    expect(formatPinAttributionLabel(userPin.pinnedBy)).toBe('Pinned by Helper')

    const pinnedHtml = renderToStaticMarkup(
      createElement(BotBubbleItem, {
        ...baseProps,
        item: { kind: 'assistant', id: '7', text: 'Pinned answer', thinking: '', streaming: false, at: 1000 },
        pin: userPin,
      }),
    )
    expect(pinnedHtml).toContain('data-testid="bot-pin-btn"')
    expect(pinnedHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(pinnedHtml).toContain('Pinned by Helper')

    // Streaming assistant bubble has NO pin action.
    const streamingHtml = renderToStaticMarkup(
      createElement(BotBubbleItem, {
        ...baseProps,
        item: { kind: 'assistant', id: '8', text: 'Still streaming…', thinking: '', streaming: true, at: 1100 },
      }),
    )
    expect(streamingHtml).not.toContain('data-testid="bot-pin-btn"')

    // System-origin message has NO pin action.
    const systemHtml = renderToStaticMarkup(
      createElement(BotBubbleItem, {
        ...baseProps,
        item: {
          kind: 'user',
          id: '9',
          text: 'Child settled',
          origin: { kind: 'system', source: 'sub-bot-settle', label: 'Sub-bot' },
          at: 1200,
        },
      }),
    )
    expect(systemHtml).not.toContain('data-testid="bot-pin-btn"')
  })
})
