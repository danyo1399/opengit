import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COMPACTION_INTERRUPTED_NOTICE_TEXT,
  COMPACTION_START_NOTICE_TEXT,
  transcriptItemKey,
  type AgentModelInfo,
  type AgentTranscriptItem,
} from '../src/shared/agentChat'
import {
  BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE,
  BOT_TRANSCRIPT_MAX_PAGE_SIZE,
  clampTranscriptPageLimit,
  defaultBotSettings,
  initialBotTranscriptPaginationState,
  mergeOlderTranscriptPageState,
  prependOlderTranscriptItems,
  transcriptHasMessageId,
  type BotDetail,
  type BotSummary,
  type BotTranscriptPageResult,
} from '../src/shared/bots'
import { sanitizeTranscriptPageForWeb } from '../src/shared/remoteWeb'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { openSqliteConnection } from '../src/main/db/sqlite'
import {
  createAutoScrollController,
  type AutoScrollScheduler,
  type ScrollableElementLike,
} from '../src/renderer/src/components/chat/useTranscriptAutoScroll'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function makeTempDir(prefix = 'opengit-bot-page-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

const MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in',
  images: false,
}

function createFakeBackend(): {
  backend: AiBackend
  emitToBot: (botId: string, event: AgentChatSessionEvent) => void
} {
  const listenersBySession = new Map<string, Set<(event: AgentChatSessionEvent) => void>>()
  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [MODEL]
    },
    async listChatModels() {
      return [MODEL]
    },
    async resolveModel() {
      return MODEL
    },
    async complete() {
      return { text: '', model: MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: MODEL }
    },
    async syncSettings() {
      // no-op
    },
    shutdown() {
      // no-op
    },
    async createChatSession(sessionOpts): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const sessionKey = sessionOpts.sessionId ?? 'default'
      listenersBySession.set(sessionKey, listeners)
      let streaming = false
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of [...listeners]) listener(event)
      }
      return {
        get model() {
          return MODEL
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionOpts.sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async setModel() {
          return MODEL
        },
        async syncModel() {
          // no-op
        },
        async prepareAttachments() {
          return { images: [], text: '', shown: [] }
        },
        async prompt(message) {
          streaming = true
          emit({ type: 'text', delta: `Reply to: ${message}` })
          emit({ type: 'message_end' })
          streaming = false
          emit({ type: 'settled', aborted: false })
        },
        async steer() {
          // no-op
        },
        async abort() {
          streaming = false
        },
        dispose() {
          listeners.clear()
        },
      }
    },
  }
  return {
    backend,
    emitToBot(botId, event) {
      const set = listenersBySession.get(botId)
      if (!set) return
      for (const listener of [...set]) listener(event)
    },
  }
}

function seedBotWithMessages(
  dbPath: string,
  botId: string,
  count: number,
  options?: { includeMixedKinds?: boolean },
): number[] {
  const db = openBotsDb(dbPath)
  try {
    db.insertBot({
      id: botId,
      name: 'Paginated Bot',
      parentBotId: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      about: 'Long-lived test bot.',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: true,
      lastMessage: `Message ${count}`,
      lastMessageAt: 1_700_000_000_000 + count * 1000,
      unread: 0,
    })
    const ids: number[] = []
    for (let i = 1; i <= count; i++) {
      const at = 1_700_000_000_000 + i * 1000
      let item: AgentTranscriptItem
      if (options?.includeMixedKinds && i % 10 === 3) {
        item = {
          kind: 'tool',
          id: `call-${i}`,
          name: 'bash',
          summary: `echo step ${i}`,
          status: 'done',
          output: `step ${i}`,
          at,
        }
      } else if (options?.includeMixedKinds && i % 10 === 5) {
        item = {
          kind: 'approval',
          requestId: `req-${i}`,
          tool: 'bash',
          summary: `approve ${i}`,
          answer: 'allowed',
          at,
        }
      } else if (options?.includeMixedKinds && i % 10 === 7) {
        item = {
          kind: 'notice',
          text: `Compacted conversation at step ${i}.`,
          tone: 'info',
          at,
        }
      } else if (options?.includeMixedKinds && i % 10 === 9) {
        item = {
          kind: 'user',
          text: `Routine trigger ${i}`,
          origin: {
            kind: 'system',
            source: 'routine',
            routineId: `r-${i}`,
            routineName: 'Nightly Check',
            label: 'Routine: Nightly Check',
          },
          at,
        }
      } else if (i % 2 === 1) {
        item = {
          kind: 'user',
          text: `User turn ${i}`,
          at,
        }
      } else {
        item = {
          kind: 'assistant',
          text: `Assistant reply ${i}`,
          thinking: `Thought ${i}`,
          streaming: false,
          at,
        }
      }
      ids.push(db.insertMessage(botId, item, at))
    }
    return ids
  } finally {
    db.close()
  }
}

describe('BotsDb keyset transcript pagination', () => {
  it('handles empty bots, single pages, and limit clamping accurately', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    db.insertBot({
      id: 'empty-bot',
      name: 'Empty',
      createdAt: 1000,
      updatedAt: 1000,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const empty = db.hydrateTranscriptPage('empty-bot')
    expect(empty.transcript.items).toEqual([])
    expect(empty.page).toEqual({
      hasMore: false,
      hasNewer: false,
      oldestMessageId: null,
      newestMessageId: null,
      loadedCount: 0,
    })
    expect(db.hydrateTranscriptAround('empty-bot', 1)).toBeNull()

    expect(clampTranscriptPageLimit(undefined)).toBe(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(clampTranscriptPageLimit(0)).toBe(1)
    expect(clampTranscriptPageLimit(-50)).toBe(1)
    expect(clampTranscriptPageLimit(999)).toBe(BOT_TRANSCRIPT_MAX_PAGE_SIZE)
    expect(clampTranscriptPageLimit(42.9)).toBe(42)

    // Seed exactly 10 messages (single page boundary).
    const ids: number[] = []
    for (let i = 1; i <= 10; i++) {
      ids.push(db.insertMessage('empty-bot', { kind: 'user', text: `Msg ${i}` }, 2000 + i))
    }
    const exact = db.hydrateTranscriptPage('empty-bot', { limit: 10 })
    expect(exact.transcript.items).toHaveLength(10)
    expect(exact.page).toEqual({
      hasMore: false,
      hasNewer: false,
      oldestMessageId: ids[0],
      newestMessageId: ids[9],
      loadedCount: 10,
    })
  })

  it('walks multi-page history via beforeMessageId with zero duplicates, zero gaps, and live-append stability', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const ids = seedBotWithMessages(dbPath, 'bot-walk', 250, { includeMixedKinds: true })

    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    // Latest page defaults to 100.
    const page1 = db.hydrateTranscriptPage('bot-walk')
    expect(page1.transcript.items).toHaveLength(100)
    expect(page1.page).toEqual({
      hasMore: true,
      hasNewer: false,
      oldestMessageId: ids[150],
      newestMessageId: ids[249],
      loadedCount: 100,
    })

    // Append 5 live messages while user is paginating older history — cursor must remain stable!
    const liveIds: number[] = []
    for (let i = 251; i <= 255; i++) {
      liveIds.push(db.insertMessage('bot-walk', { kind: 'user', text: `Live ${i}` }, 1_700_000_000_000 + i * 1000))
    }

    const page2 = db.hydrateTranscriptPage('bot-walk', { beforeMessageId: page1.page.oldestMessageId!, limit: 100 })
    expect(page2.transcript.items).toHaveLength(100)
    expect(page2.page).toEqual({
      hasMore: true,
      hasNewer: true,
      oldestMessageId: ids[50],
      newestMessageId: ids[149],
      loadedCount: 100,
    })

    const page3 = db.hydrateTranscriptPage('bot-walk', { beforeMessageId: page2.page.oldestMessageId!, limit: 100 })
    expect(page3.transcript.items).toHaveLength(50)
    expect(page3.page).toEqual({
      hasMore: false,
      hasNewer: true,
      oldestMessageId: ids[0],
      newestMessageId: ids[49],
      loadedCount: 50,
    })

    // Before first message returns empty with hasMore: false.
    const pastStart = db.hydrateTranscriptPage('bot-walk', { beforeMessageId: page3.page.oldestMessageId!, limit: 100 })
    expect(pastStart.transcript.items).toEqual([])
    expect(pastStart.page.hasMore).toBe(false)

    // Combine all walked pages oldest -> newest and verify exact 1..250 sequence with zero duplicates or gaps.
    const walkedRowIds = [
      ...[...page3.rowIds.values()],
      ...[...page2.rowIds.values()],
      ...[...page1.rowIds.values()],
    ]
    expect(walkedRowIds).toEqual(ids)

    // Verify all mixed item kinds hydrated properly and notices carry stable IDs.
    const allItems = [...page3.transcript.items, ...page2.transcript.items, ...page1.transcript.items]
    expect(allItems.some((i) => i.kind === 'tool')).toBe(true)
    expect(allItems.some((i) => i.kind === 'approval')).toBe(true)
    expect(allItems.some((i) => i.kind === 'notice' && Boolean(i.id))).toBe(true)
    expect(allItems.some((i) => i.kind === 'user' && i.origin?.kind === 'system' && i.origin.source === 'routine')).toBe(
      true,
    )

    // Latest page now includes the 5 newly appended live messages.
    const refreshedLatest = db.hydrateTranscriptPage('bot-walk')
    expect(refreshedLatest.page.newestMessageId).toBe(liveIds[4])
    expect(refreshedLatest.transcript.items).toHaveLength(100)
  })

  it('loads bounded around-windows at start, middle, end, limit=1, and rejects missing/cross-bot targets', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const ids = seedBotWithMessages(dbPath, 'bot-around', 250)

    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    // Middle window
    const mid = db.hydrateTranscriptAround('bot-around', ids[124], { limit: 40 })
    expect(mid).not.toBeNull()
    expect(mid!.transcript.items).toHaveLength(40)
    expect(mid!.page.hasMore).toBe(true)
    expect(mid!.page.hasNewer).toBe(true)
    expect(transcriptHasMessageId(mid!.transcript, ids[124])).toBe(true)
    expect(mid!.page.oldestMessageId).toBe(ids[105])
    expect(mid!.page.newestMessageId).toBe(ids[144])

    // Near start: fills remaining budget from newer side
    const nearStart = db.hydrateTranscriptAround('bot-around', ids[2], { limit: 40 })
    expect(nearStart).not.toBeNull()
    expect(nearStart!.transcript.items).toHaveLength(40)
    expect(nearStart!.page.hasMore).toBe(false)
    expect(nearStart!.page.hasNewer).toBe(true)
    expect(nearStart!.page.oldestMessageId).toBe(ids[0])
    expect(nearStart!.page.newestMessageId).toBe(ids[39])

    // Near end: fills remaining budget from older side
    const nearEnd = db.hydrateTranscriptAround('bot-around', ids[247], { limit: 40 })
    expect(nearEnd).not.toBeNull()
    expect(nearEnd!.transcript.items).toHaveLength(40)
    expect(nearEnd!.page.hasMore).toBe(true)
    expect(nearEnd!.page.hasNewer).toBe(false)
    expect(nearEnd!.page.oldestMessageId).toBe(ids[210])
    expect(nearEnd!.page.newestMessageId).toBe(ids[249])

    // limit=1 returns only target
    const single = db.hydrateTranscriptAround('bot-around', ids[100], { limit: 1 })
    expect(single).not.toBeNull()
    expect(single!.transcript.items).toHaveLength(1)
    expect(single!.page).toEqual({
      hasMore: true,
      hasNewer: true,
      oldestMessageId: ids[100],
      newestMessageId: ids[100],
      loadedCount: 1,
    })

    // Missing message and cross-bot target return null
    expect(db.hydrateTranscriptAround('bot-around', 999_999)).toBeNull()
    expect(db.hydrateTranscriptAround('other-bot', ids[10])).toBeNull()
  })

  it('uses idx_bot_messages_bot_id_id index for keyset queries and preserves cross-page compaction pairs', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    db.insertBot({
      id: 'bot-comp',
      name: 'Compactor',
      createdAt: 1000,
      updatedAt: 1000,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: true,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const m1 = db.insertMessage('bot-comp', { kind: 'user', text: 'Before compaction' }, 1001)
    const mStart = db.insertMessage(
      'bot-comp',
      { kind: 'notice', text: COMPACTION_START_NOTICE_TEXT, tone: 'info' },
      1002,
    )
    const mEnd = db.insertMessage(
      'bot-comp',
      { kind: 'notice', text: 'Compacted conversation (~20k → ~4k tokens).', tone: 'info' },
      1003,
    )
    const mOrphan = db.insertMessage(
      'bot-comp',
      { kind: 'notice', text: COMPACTION_START_NOTICE_TEXT, tone: 'info' },
      1004,
    )
    const mLast = db.insertMessage('bot-comp', { kind: 'user', text: 'After orphan' }, 1005)

    // Hydrate page ending right on mStart (its matching mEnd is on the newer page!):
    // mStart MUST stay intact as "Compacting the conversation…" and NOT be corrupted to "Compaction interrupted."
    const olderPage = db.hydrateTranscriptPage('bot-comp', { beforeMessageId: mEnd, limit: 2 })
    expect(olderPage.transcript.items).toHaveLength(2)
    expect(olderPage.transcript.items[0]).toMatchObject({ kind: 'user', id: String(m1) })
    expect(olderPage.transcript.items[1]).toMatchObject({
      kind: 'notice',
      id: String(mStart),
      text: COMPACTION_START_NOTICE_TEXT,
    })

    // Latest page containing the truly unmatched mOrphan normalizes mOrphan to "Compaction interrupted."
    const latestPage = db.hydrateTranscriptPage('bot-comp', { limit: 3 })
    expect(latestPage.transcript.items[0]).toMatchObject({ kind: 'notice', id: String(mEnd) })
    expect(latestPage.transcript.items[1]).toMatchObject({
      kind: 'notice',
      id: String(mOrphan),
      text: COMPACTION_INTERRUPTED_NOTICE_TEXT,
    })
    expect(latestPage.transcript.items[2]).toMatchObject({ kind: 'user', id: String(mLast) })

    // Verify EXPLAIN QUERY PLAN uses idx_bot_messages_bot_id_id with no temp B-tree sort.
    const raw = openSqliteConnection(dbPath)
    cleanups.push(() => raw.close())
    const plans = [
      raw.prepare('EXPLAIN QUERY PLAN SELECT id FROM bot_messages WHERE bot_id = ? ORDER BY id DESC LIMIT 100').all('bot-comp'),
      raw
        .prepare('EXPLAIN QUERY PLAN SELECT id FROM bot_messages WHERE bot_id = ? AND id < ? ORDER BY id DESC LIMIT 100')
        .all('bot-comp', mLast),
      raw
        .prepare('EXPLAIN QUERY PLAN SELECT id FROM bot_messages WHERE bot_id = ? AND id > ? ORDER BY id ASC LIMIT 50')
        .all('bot-comp', m1),
    ]
    for (const planRows of plans) {
      const details = planRows.map((r) => String(r.detail ?? '')).join(' | ')
      expect(details).toContain('idx_bot_messages_bot_id_id')
      expect(details).not.toContain('USE TEMP B-TREE')
    }
  })
})

describe('BotsService pagination contracts and Remote Web pagination routes', () => {
  it('returns bounded latest page on BotDetail, serves older & around pages, and keeps paging coherent across live appends', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const ids = seedBotWithMessages(dbPath, 'bot-svc', 230, { includeMixedKinds: true })

    // Seed a path-only attachment in an early message (outside the latest 100 page)
    const oldFilePath = path.join(dir, 'early-note.txt')
    await fs.writeFile(oldFilePath, 'early note content', 'utf8')
    const seedDb = openBotsDb(dbPath)
    seedDb.insertMessage(
      'bot-svc',
      {
        kind: 'user',
        text: 'Early local file',
        attachments: [{ name: 'early-note.txt', path: oldFilePath, mimeType: 'text/plain', stored: false }],
      },
      1_700_000_000_500,
    )
    seedDb.close()

    const { backend } = createFakeBackend()
    const eventBus = createEventBus()
    const manager = createBotsApi({
      dataDir: () => dir,
      backend,
      eventBus,
    })
    cleanups.push(() => manager.shutdown())

    const opened = await manager.api.open('bot-svc')
    expect(opened.transcript.items).toHaveLength(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(opened.transcriptPage).toEqual({
      hasMore: true,
      hasNewer: false,
      oldestMessageId: expect.any(Number),
      newestMessageId: expect.any(Number),
      loadedCount: BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE,
    })
    expect(opened.bot.id).toBe('bot-svc')

    // Path-only media URL lookup still finds attachments from older messages without full hydration.
    const mediaUrl = await manager.api.getAttachmentMediaUrl('bot-svc', { path: oldFilePath })
    expect(mediaUrl).toMatch(/^opengit-media:\/\//)

    // Validation on IPC methods
    await expect(manager.api.listMessagesPage('bot-svc', { beforeMessageId: 0 })).rejects.toThrow(/beforeMessageId/i)
    await expect(manager.api.getMessagesAround('bot-svc', -5)).rejects.toThrow(/message ID/i)
    expect(await manager.api.getMessagesAround('bot-svc', 999_999)).toBeNull()

    // Send a live message — creates live session and appends user + assistant messages.
    await manager.api.prompt('bot-svc', 'Fresh live message')
    const reopened = await manager.api.open('bot-svc')
    expect(reopened.transcript.items).toHaveLength(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(reopened.transcriptPage?.hasMore).toBe(true)
    expect(reopened.transcriptPage?.hasNewer).toBe(false)
    expect(reopened.transcript.items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'Reply to: [Message from the user:]\n\nFresh live message',
    })

    // Walk back from reopened latest page — no overlap with reopened oldestMessageId!
    const older = await manager.api.listMessagesPage('bot-svc', {
      beforeMessageId: reopened.transcriptPage!.oldestMessageId!,
      limit: 50,
    })
    expect(older.items).toHaveLength(50)
    expect(older.page.newestMessageId!).toBeLessThan(reopened.transcriptPage!.oldestMessageId!)
    expect(older.page.hasMore).toBe(true)

    // Load around an old message (ids[5]) -> returns bounded window with hasNewer: true
    const around = await manager.api.getMessagesAround('bot-svc', ids[5], { limit: 30 })
    expect(around).not.toBeNull()
    expect(around!.items).toHaveLength(30)
    expect(around!.page.hasNewer).toBe(true)
    expect(around!.items.some((item) => (item.kind === 'user' || item.kind === 'assistant') && item.id === String(ids[5]))).toBe(true)

    // Start Remote Web server against this real BotsService and test HTTP routes, sanitization, and validation!
    const webDistDir = path.join(dir, 'remote-web-dist')
    await fs.mkdir(webDistDir, { recursive: true })
    await fs.writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    const server = createRemoteWebServer({
      dataDir: () => dir,
      getProfileName: () => 'Test',
      webDistDir,
      bots: manager.api,
      eventBus,
      getBotHomeDir: (id) => path.join(dir, 'bots', id),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(() => server.close())
    await server.start()
    const { apiKey } = await server.api.generateApiKey()
    const status = await server.api.status()
    const baseUrl = status.url!

    // Unauthenticated requests are rejected with 401.
    const unauthPage = await fetch(`${baseUrl}/api/bots/bot-svc/messages`)
    expect(unauthPage.status).toBe(401)
    const unauthAround = await fetch(`${baseUrl}/api/bots/bot-svc/messages/around/${ids[5]}`)
    expect(unauthAround.status).toBe(401)

    // Authenticate
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-opengit-remote': '1' },
      body: JSON.stringify({ apiKey }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]
    const authHeaders = { Cookie: cookie, 'x-opengit-remote': '1' }

    // GET /api/bots/bot-svc returns latest page + transcriptPage
    const detailRes = await fetch(`${baseUrl}/api/bots/bot-svc`, { headers: authHeaders })
    expect(detailRes.status).toBe(200)
    expect(detailRes.headers.get('cache-control')).toBe('no-store')
    expect(detailRes.headers.get('content-security-policy')).toContain("style-src 'self'")
    const detailJson = (await detailRes.json()) as {
      transcript: { items: AgentTranscriptItem[] }
      transcriptPage: { hasMore: boolean; hasNewer: boolean; oldestMessageId: number; loadedCount: number }
    }
    expect(detailJson.transcript.items).toHaveLength(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(detailJson.transcriptPage.hasMore).toBe(true)
    expect(detailJson.transcriptPage.hasNewer).toBe(false)

    // GET /api/bots/bot-svc/messages?beforeMessageId=...&limit=40
    const olderRes = await fetch(
      `${baseUrl}/api/bots/bot-svc/messages?beforeMessageId=${detailJson.transcriptPage.oldestMessageId}&limit=40`,
      { headers: authHeaders },
    )
    expect(olderRes.status).toBe(200)
    expect(olderRes.headers.get('cache-control')).toBe('no-store')
    const olderJson = (await olderRes.json()) as BotTranscriptPageResult
    expect(olderJson.items).toHaveLength(40)
    expect(olderJson.page.newestMessageId!).toBeLessThan(detailJson.transcriptPage.oldestMessageId)

    // GET /api/bots/bot-svc/messages/around/:id?limit=30
    const aroundRes = await fetch(`${baseUrl}/api/bots/bot-svc/messages/around/${ids[5]}?limit=30`, {
      headers: authHeaders,
    })
    expect(aroundRes.status).toBe(200)
    const aroundJson = (await aroundRes.json()) as BotTranscriptPageResult
    expect(aroundJson.items).toHaveLength(30)
    expect(aroundJson.page.hasNewer).toBe(true)

    // Ensure local paths are stripped on older/around pages!
    const rawPageText = JSON.stringify(
      sanitizeTranscriptPageForWeb(
        {
          items: [
            {
              kind: 'user',
              id: '10',
              text: 'Attached file',
              attachments: [
                {
                  name: 'secret.png',
                  path: '/Users/alice/private/secret.png',
                  attachmentId: 'att-1',
                  attachmentKind: 'image',
                  sizeBytes: 2048,
                },
              ],
            },
          ],
          page: { hasMore: false, hasNewer: false, oldestMessageId: 10, newestMessageId: 10, loadedCount: 1 },
        },
        'bot-svc',
      ),
    )
    expect(rawPageText).not.toContain('/Users/alice')
    expect(rawPageText).toContain('/api/bots/bot-svc/attachments/att-1/content')

    // Validation & error codes
    expect((await fetch(`${baseUrl}/api/bots/bot-svc/messages?beforeMessageId=abc`, { headers: authHeaders })).status).toBe(400)
    expect((await fetch(`${baseUrl}/api/bots/bot-svc/messages?limit=0`, { headers: authHeaders })).status).toBe(400)
    expect((await fetch(`${baseUrl}/api/bots/bot-svc/messages/around/notanumber`, { headers: authHeaders })).status).toBe(400)
    expect((await fetch(`${baseUrl}/api/bots/bot-svc/messages/around/999999`, { headers: authHeaders })).status).toBe(404)
    expect(
      (await fetch(`${baseUrl}/api/bots/bot-svc/messages`, { method: 'POST', headers: authHeaders })).status,
    ).toBe(405)
  })
})

describe('shared transcript merge, stable keys, and auto-scroll prepend preservation', () => {
  it('prepends older items without duplicates, preserves object identity, and keeps keys stable across all item kinds', () => {
    const existing: AgentTranscriptItem[] = [
      { kind: 'user', id: '101', text: 'Existing user' },
      { kind: 'tool', id: 'call-102', name: 'bash', summary: 'ls', status: 'done', output: 'ok' },
      { kind: 'approval', requestId: 'req-103', tool: 'bash', summary: 'rm', answer: 'denied' },
      { kind: 'notice', id: '104', text: 'Compacted conversation.', tone: 'info' },
      { kind: 'assistant', id: '105', text: 'Existing reply', thinking: '', streaming: false },
    ]
    const keysBefore = existing.map((item, idx) => transcriptItemKey(item, idx))

    const older: AgentTranscriptItem[] = [
      { kind: 'user', id: '99', text: 'Older user' },
      { kind: 'assistant', id: '100', text: 'Older reply', thinking: '', streaming: false },
      // Overlapping duplicate from boundary race must be ignored:
      { kind: 'user', id: '101', text: 'Duplicate existing user' },
      { kind: 'notice', id: '104', text: 'Duplicate notice', tone: 'info' },
    ]

    const { items: merged, addedCount } = prependOlderTranscriptItems(existing, older)
    expect(addedCount).toBe(2)
    expect(merged).toHaveLength(7)
    // Exact object identity preserved for all existing items!
    for (let i = 0; i < existing.length; i++) {
      expect(merged[i + 2]).toBe(existing[i])
      expect(transcriptItemKey(merged[i + 2], i + 2)).toBe(keysBefore[i])
    }

    const initialPage = initialBotTranscriptPaginationState({
      hasMore: true,
      hasNewer: false,
      oldestMessageId: 101,
      newestMessageId: 105,
      loadedCount: 5,
    })
    const nextPage = mergeOlderTranscriptPageState(
      initialPage,
      { hasMore: false, hasNewer: true, oldestMessageId: 99, newestMessageId: 100, loadedCount: 2 },
      addedCount,
      older.length,
    )
    expect(nextPage).toMatchObject({
      hasMore: false,
      hasNewer: false,
      oldestMessageId: 99,
      newestMessageId: 105,
      loadedCount: 7,
      loadingOlder: false,
      error: null,
      prependSeq: 1,
    })

    // Merging 0 newly added items (empty or all duplicates) must NOT increment prependSeq
    const noOpPage = mergeOlderTranscriptPageState(
      nextPage,
      { hasMore: false, hasNewer: true, oldestMessageId: 99, newestMessageId: 100, loadedCount: 2 },
      0,
      2,
    )
    expect(noOpPage.prependSeq).toBe(1)
  })

  it('adjustForPrepend and adjustScrollByDelta preserve visual viewport offset without spurious re-pin', () => {
    const pinnedChanges: boolean[] = []
    let scrollHeight = 2000
    let scrollTop = 20
    const clientHeight = 600
    const el: ScrollableElementLike = {
      get scrollTop() {
        return scrollTop
      },
      set scrollTop(v: number) {
        scrollTop = v
      },
      get scrollHeight() {
        return scrollHeight
      },
      get clientHeight() {
        return clientHeight
      },
    }
    const scheduler: AutoScrollScheduler = {
      requestFrame: () => 1,
      cancelFrame: () => undefined,
    }
    const controller = createAutoScrollController({
      getElement: () => el,
      onPinnedChange: (p) => pinnedChanges.push(p),
      scheduler,
    })

    // Simulate prepending 100 items adding 3500px above current viewport
    const beforeHeight = scrollHeight
    const beforeTop = scrollTop
    scrollHeight = 5500
    controller.adjustForPrepend(beforeHeight, beforeTop)

    expect(scrollTop).toBe(3520)
    expect(controller.isPinned()).toBe(false)

    // Subsequent browser scroll event at the adjusted position must keep unpinned state
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
    expect(pinnedChanges.at(-1)).toBe(false)

    // adjustScrollByDelta shifts scrollTop by the anchored element's exact viewport delta even when bottom grew too
    scrollHeight = 7200
    controller.adjustScrollByDelta(1200)
    expect(scrollTop).toBe(4720)
    expect(controller.isPinned()).toBe(false)
    controller.handleScroll()
    expect(controller.isPinned()).toBe(false)
  })
})

describe('useBots store transcript pagination, around-window jump, and live event coherence', () => {
  const botsApiMock = {
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    open: vi.fn<(botId: string) => Promise<BotDetail>>(),
    listMessagesPage: vi.fn<(botId: string, opts?: { beforeMessageId?: number; limit?: number }) => Promise<BotTranscriptPageResult>>(),
    getMessagesAround: vi.fn<(botId: string, messageId: number) => Promise<BotTranscriptPageResult | null>>(),
    prompt: vi.fn(),
    steerQueued: vi.fn(),
    removeQueued: vi.fn(),
    abort: vi.fn(),
    compact: vi.fn(),
    setModel: vi.fn(),
    setReasoningEffort: vi.fn(),
    answer: vi.fn(),
    markRead: vi.fn<() => Promise<void>>(),
    listAttachments: vi.fn(),
    getAttachment: vi.fn(),
    deleteAttachment: vi.fn(),
    listKnowledge: vi.fn(),
    saveSkill: vi.fn(),
    deleteKnowledge: vi.fn(),
    listRules: vi.fn(),
    deleteRule: vi.fn(),
    listPinnedMessages: vi.fn(),
    setMessagePinned: vi.fn(),
    searchMessages: vi.fn(),
  }

  let useBots: typeof import('../src/renderer/src/state/botStore')['useBots']

  const makeBot = (): BotSummary => ({
    id: 'bot-store-page',
    name: 'Pager',
    parentBotId: null,
    groupId: null,
    about: '',
    createdAt: 1000,
    updatedAt: 1000,
    model: null,
    resolvedModel: MODEL,
    reasoningEffort: null,
    settings: defaultBotSettings(),
    mcpServers: [],
    homeDir: '/tmp/bots/bot-store-page',
    piSessionFile: 'chat-history.jsonl',
    greeted: true,
    lastMessage: 'Latest',
    lastMessageAt: 5000,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
  })

  beforeEach(async () => {
    vi.resetModules()
    vi.doMock('@renderer/api/client', () => ({
      api: { bots: botsApiMock },
      errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    }))
    vi.doMock('@renderer/state/uiStore', () => ({
      toast: vi.fn(),
    }))
    vi.clearAllMocks()
    botsApiMock.markRead.mockResolvedValue(undefined)
    const mod = await import('../src/renderer/src/state/botStore')
    useBots = mod.useBots
    useBots.getState().reset()
  })

  it('hydrates latest page, loads older pages with error/retry, folds live events, and jumps around + back to latest', async () => {
    const bot = makeBot()
    botsApiMock.open.mockResolvedValueOnce({
      bot,
      transcript: {
        items: [
          { kind: 'user', id: '201', text: 'Msg 201', at: 201 },
          { kind: 'assistant', id: '202', text: 'Msg 202', thinking: '', streaming: false, at: 202 },
        ],
        busy: false,
      },
      transcriptPage: {
        hasMore: true,
        hasNewer: false,
        oldestMessageId: 201,
        newestMessageId: 202,
        loadedCount: 2,
      },
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
    })

    await useBots.getState().openBot(bot.id)
    expect(useBots.getState().transcriptPagination[bot.id]).toMatchObject({
      hasMore: true,
      hasNewer: false,
      oldestMessageId: 201,
      newestMessageId: 202,
      loadedCount: 2,
      loadingOlder: false,
      error: null,
    })

    // Failure surfaces error without dropping items or hasMore
    botsApiMock.listMessagesPage.mockRejectedValueOnce(new Error('DB busy'))
    expect(await useBots.getState().loadOlderMessages(bot.id)).toBe(false)
    expect(useBots.getState().transcriptPagination[bot.id]).toMatchObject({
      hasMore: true,
      loadingOlder: false,
      error: 'DB busy',
    })

    // Retry succeeds and prepends older items without duplicates
    botsApiMock.listMessagesPage.mockResolvedValueOnce({
      items: [
        { kind: 'user', id: '199', text: 'Msg 199', at: 199 },
        { kind: 'assistant', id: '200', text: 'Msg 200', thinking: '', streaming: false, at: 200 },
      ],
      page: {
        hasMore: true,
        hasNewer: true,
        oldestMessageId: 199,
        newestMessageId: 200,
        loadedCount: 2,
      },
    })
    expect(await useBots.getState().loadOlderMessages(bot.id)).toBe(true)
    expect(botsApiMock.listMessagesPage).toHaveBeenLastCalledWith(bot.id, { beforeMessageId: 201 })
    expect(useBots.getState().transcripts[bot.id].items.map((i) => (i.kind === 'user' || i.kind === 'assistant' ? i.id : ''))).toEqual([
      '199',
      '200',
      '201',
      '202',
    ])
    expect(useBots.getState().transcriptPagination[bot.id]).toMatchObject({
      hasMore: true,
      hasNewer: false,
      oldestMessageId: 199,
      newestMessageId: 202,
      loadedCount: 4,
      error: null,
    })

    // Live events append coherently after paging and advance newestMessageId without shifting oldestMessageId
    useBots.getState().observeEvent(bot.id, { type: 'user', text: 'Live 203', messageId: '203', timestamp: 203 })
    useBots.getState().observeEvent(bot.id, { type: 'text', delta: 'Live reply 204' })
    useBots.getState().observeEvent(bot.id, { type: 'message_end', messageId: '204', timestamp: 204 })
    useBots.getState().observeEvent(bot.id, { type: 'settled', aborted: false })

    expect(useBots.getState().transcripts[bot.id].items).toHaveLength(6)
    expect(useBots.getState().transcriptPagination[bot.id]).toMatchObject({
      oldestMessageId: 199,
      newestMessageId: 204,
      hasMore: true,
      hasNewer: false,
    })

    // Jumping to an already-loaded message does not call getMessagesAround
    expect(await useBots.getState().loadMessagesAround(bot.id, 199)).toBe(true)
    expect(botsApiMock.getMessagesAround).not.toHaveBeenCalled()

    // Jumping to an unloaded far-older message loads the around-window with hasNewer: true
    botsApiMock.getMessagesAround.mockResolvedValueOnce({
      items: [
        { kind: 'user', id: '9', text: 'Msg 9', at: 9 },
        { kind: 'assistant', id: '10', text: 'Msg 10', thinking: '', streaming: false, at: 10 },
        { kind: 'user', id: '11', text: 'Msg 11', at: 11 },
      ],
      page: {
        hasMore: true,
        hasNewer: true,
        oldestMessageId: 9,
        newestMessageId: 11,
        loadedCount: 3,
      },
    })
    expect(await useBots.getState().loadMessagesAround(bot.id, 10)).toBe(true)
    expect(botsApiMock.getMessagesAround).toHaveBeenCalledWith(bot.id, 10)
    expect(useBots.getState().transcriptPagination[bot.id]).toMatchObject({
      hasMore: true,
      hasNewer: true,
      oldestMessageId: 9,
      newestMessageId: 11,
      liveUpdatesPending: false,
    })

    // Live events arriving while viewing detached older window do NOT create gaps in items; mark liveUpdatesPending!
    useBots.getState().observeEvent(bot.id, { type: 'user', text: 'Detached live 205', messageId: '205', timestamp: 205 })
    useBots.getState().observeEvent(bot.id, { type: 'queued', id: 'q-1', text: 'Queued item' })
    expect(useBots.getState().transcripts[bot.id].items).toHaveLength(3)
    expect(useBots.getState().transcripts[bot.id].queued).toEqual([{ id: 'q-1', text: 'Queued item' }])
    expect(useBots.getState().transcriptPagination[bot.id].liveUpdatesPending).toBe(true)

    // Jumping back to latest restores the live tail and clears detached state
    botsApiMock.listMessagesPage.mockResolvedValueOnce({
      items: [
        { kind: 'user', id: '204', text: 'Msg 204', at: 204 },
        { kind: 'user', id: '205', text: 'Detached live 205', at: 205 },
      ],
      page: {
        hasMore: true,
        hasNewer: false,
        oldestMessageId: 204,
        newestMessageId: 205,
        loadedCount: 2,
      },
      busy: false,
    })
    expect(await useBots.getState().loadLatestMessages(bot.id)).toBe(true)
    expect(useBots.getState().transcriptPagination[bot.id]).toMatchObject({
      hasMore: true,
      hasNewer: false,
      oldestMessageId: 204,
      newestMessageId: 205,
      liveUpdatesPending: false,
    })

    // Sending a prompt while detached automatically loads latest first so live reply appends with no gap
    botsApiMock.getMessagesAround.mockResolvedValueOnce({
      items: [{ kind: 'user', id: '5', text: 'Msg 5', at: 5 }],
      page: { hasMore: true, hasNewer: true, oldestMessageId: 5, newestMessageId: 5, loadedCount: 1 },
    })
    await useBots.getState().loadMessagesAround(bot.id, 5)
    expect(useBots.getState().transcriptPagination[bot.id].hasNewer).toBe(true)

    botsApiMock.listMessagesPage.mockResolvedValueOnce({
      items: [{ kind: 'user', id: '205', text: 'Latest 205', at: 205 }],
      page: { hasMore: true, hasNewer: false, oldestMessageId: 205, newestMessageId: 205, loadedCount: 1 },
      busy: false,
    })
    botsApiMock.prompt.mockResolvedValueOnce(undefined)
    expect(await useBots.getState().sendPrompt(bot.id, 'Back at latest')).toBe(true)
    expect(useBots.getState().transcriptPagination[bot.id].hasNewer).toBe(false)
    expect(botsApiMock.prompt).toHaveBeenCalledWith(bot.id, 'Back at latest', undefined)
  })

  it('clears in-flight batched live events before committing loadLatestMessages and loadMessagesAround and only bumps prependSeq when items are actually prepended', async () => {
    const pendingFrames: Array<() => void> = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    let nextRafId = 1
    const rafCallbacks = new Map<number, () => void>()
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, () => cb(Date.now()))
      pendingFrames.push(() => {
        const fn = rafCallbacks.get(id)
        if (fn) {
          rafCallbacks.delete(id)
          fn()
        }
      })
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      rafCallbacks.delete(id)
    }) as typeof cancelAnimationFrame

    try {
      vi.resetModules()
      vi.doMock('@renderer/api/client', () => ({
        api: { bots: botsApiMock },
        errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
      }))
      vi.doMock('@renderer/state/uiStore', () => ({
        toast: vi.fn(),
      }))
      const mod = await import('../src/renderer/src/state/botStore')
      const store = mod.useBots
      store.getState().reset()

      const bot = makeBot()
      botsApiMock.open.mockResolvedValueOnce({
        bot,
        transcript: {
          items: [{ kind: 'user', id: '201', text: 'Msg 201', at: 201 }],
          busy: false,
        },
        transcriptPage: {
          hasMore: true,
          hasNewer: false,
          oldestMessageId: 201,
          newestMessageId: 201,
          loadedCount: 1,
        },
        model: MODEL,
        reasoningEffort: 'medium',
        models: [MODEL],
      })
      await store.getState().openBot(bot.id)
      expect(store.getState().transcriptPagination[bot.id].prependSeq).toBe(0)

      // Empty / all-duplicate older page does NOT increment prependSeq
      botsApiMock.listMessagesPage.mockResolvedValueOnce({
        items: [{ kind: 'user', id: '201', text: 'Duplicate 201', at: 201 }],
        page: { hasMore: false, hasNewer: true, oldestMessageId: 201, newestMessageId: 201, loadedCount: 1 },
      })
      await store.getState().loadOlderMessages(bot.id)
      expect(store.getState().transcriptPagination[bot.id].prependSeq).toBe(0)

      // Deferred loadLatestMessages: emit live delta events while request is in flight
      let resolveLatest!: (val: BotTranscriptPageResult) => void
      botsApiMock.listMessagesPage.mockReturnValueOnce(
        new Promise<BotTranscriptPageResult>((resolve) => {
          resolveLatest = resolve
        }),
      )
      const latestPromise = store.getState().loadLatestMessages(bot.id)

      // Live streaming delta arrives while loadLatestMessages is in flight (queued in eventBatcher until rAF)
      store.getState().observeEvent(bot.id, { type: 'text', delta: 'STALE_INFLIGHT_DELTA' })
      expect(rafCallbacks.size).toBeGreaterThan(0)

      // Resolve with fresh snapshot already containing the finalized assistant message
      resolveLatest({
        items: [
          { kind: 'user', id: '201', text: 'Msg 201', at: 201 },
          { kind: 'assistant', id: '202', text: 'Final latest reply', thinking: '', streaming: false, at: 202 },
        ],
        page: { hasMore: false, hasNewer: false, oldestMessageId: 201, newestMessageId: 202, loadedCount: 2 },
        busy: false,
      })
      await latestPromise

      // Flush any scheduled rAF callbacks — stale in-flight delta must have been cleared!
      for (const run of pendingFrames.splice(0)) run()
      expect(store.getState().transcripts[bot.id].items).toHaveLength(2)
      expect(store.getState().transcripts[bot.id].items[1]).toMatchObject({
        kind: 'assistant',
        id: '202',
        text: 'Final latest reply',
      })

      // Deferred loadMessagesAround: emit live delta events while around-window request is in flight
      let resolveAround!: (val: BotTranscriptPageResult | null) => void
      botsApiMock.getMessagesAround.mockReturnValueOnce(
        new Promise<BotTranscriptPageResult | null>((resolve) => {
          resolveAround = resolve
        }),
      )
      const aroundPromise = store.getState().loadMessagesAround(bot.id, 10)
      store.getState().observeEvent(bot.id, { type: 'text', delta: 'STALE_AROUND_DELTA' })
      expect(rafCallbacks.size).toBeGreaterThan(0)

      resolveAround({
        items: [
          { kind: 'user', id: '10', text: 'Old target 10', at: 10 },
          { kind: 'assistant', id: '11', text: 'Old reply 11', thinking: '', streaming: false, at: 11 },
        ],
        page: { hasMore: true, hasNewer: true, oldestMessageId: 10, newestMessageId: 11, loadedCount: 2 },
      })
      await aroundPromise

      for (const run of pendingFrames.splice(0)) run()
      expect(store.getState().transcripts[bot.id].items).toHaveLength(2)
      expect(store.getState().transcripts[bot.id].items.map((i) => (i.kind === 'user' || i.kind === 'assistant' ? i.id : ''))).toEqual([
        '10',
        '11',
      ])
      expect(store.getState().transcriptPagination[bot.id].liveUpdatesPending).toBe(false)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
  })
})
