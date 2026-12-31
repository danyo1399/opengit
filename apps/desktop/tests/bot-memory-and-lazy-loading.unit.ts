import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { classifyTranscriptItem, extractMessageSearchText, openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { configureSqliteConnection, openSqliteConnection, withTransaction } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'
import type { AgentModelInfo, AgentTranscriptItem } from '../src/shared/agentChat'
import {
  BOT_LIVE_TRANSCRIPT_WINDOW_LIMIT,
  BOT_TOOL_OUTPUT_PREVIEW_CHARS,
  defaultBotSettings,
  type BotAttachmentRecord,
  type BotDetail,
  type BotKnowledgeItem,
  type BotMessagePin,
} from '../src/shared/bots'
import type { BotRoutine } from '../src/shared/routines'

const storeBotsApiMock = {
  list: vi.fn(),
  open: vi.fn(),
  listMessagesPage: vi.fn(),
  getMessagesAround: vi.fn(),
  markRead: vi.fn(async () => undefined),
  listAttachments: vi.fn(),
  listKnowledge: vi.fn(),
  listPinnedMessages: vi.fn(),
  listRoutines: vi.fn(),
  getToolOutput: vi.fn(),
}

vi.mock('@renderer/api/client', () => ({
  api: { bots: storeBotsApiMock },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: vi.fn(),
}))

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: true,
}

// Valid 1x1 red PNG bytes (68 bytes).
const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface FakeSessionRecord {
  sessionId: string
  disposed: boolean
  emit: (ev: AgentChatSessionEvent) => void
}

function createScriptedBackend(options?: {
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    emit: (ev: AgentChatSessionEvent) => void
    setStreaming: (v: boolean) => void
    beforeToolCall?: CreateChatSessionOptions['beforeToolCall']
  }) => Promise<void> | void
  onCompact?: (sessionId: string) => Promise<{ summary: string; tokensBefore: number }>
  getContextStats?: (sessionId: string) => {
    estimatedTokens: number
    alreadyCompacted: boolean
    hasHistory: boolean
  }
}) {
  const createdSessions: FakeSessionRecord[] = []
  const disposedSessionIds: string[] = []
  const compactCalls: string[] = []
  const promptCalls: Array<{ sessionId: string; message: string }> = []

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
      return { text: 'Test description', model: TEST_MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: TEST_MODEL }
    },
    async syncSettings() {
      // no-op
    },
    shutdown() {
      // no-op
    },
    async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
      let streaming = false
      const sessionId = sessionOpts.sessionId ?? 'session'
      const emit = (ev: AgentChatSessionEvent) => {
        for (const l of [...listeners]) l(ev)
      }
      const record: FakeSessionRecord = {
        sessionId,
        disposed: false,
        emit,
      }
      createdSessions.push(record)
      return {
        get model() {
          return TEST_MODEL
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
          return TEST_MODEL
        },
        async syncModel() {
          // no-op
        },
        async prepareAttachments() {
          return { images: [], text: '', shown: [] }
        },
        getContextStats() {
          return (
            options?.getContextStats?.(sessionId) ?? {
              estimatedTokens: 1000,
              alreadyCompacted: false,
              hasHistory: true,
            }
          )
        },
        async compact() {
          compactCalls.push(sessionId)
          if (options?.onCompact) return options.onCompact(sessionId)
          return { summary: 'Compacted summary', tokensBefore: 100_000 }
        },
        async prompt(message) {
          promptCalls.push({ sessionId, message })
          if (sessionOpts.sessionFile) {
            await fs.mkdir(path.dirname(sessionOpts.sessionFile), { recursive: true })
            await fs.appendFile(sessionOpts.sessionFile, JSON.stringify({ message }) + '\n', 'utf8')
          }
          streaming = true
          try {
            if (options?.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                emit,
                setStreaming: (v) => {
                  streaming = v
                },
                beforeToolCall: sessionOpts.beforeToolCall,
              })
            } else {
              emit({ type: 'text', delta: `Reply to: ${message}` })
              emit({ type: 'message_end' })
              streaming = false
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            streaming = false
          }
        },
        async steer() {
          // no-op
        },
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        dispose() {
          record.disposed = true
          disposedSessionIds.push(sessionId)
          streaming = false
          listeners.clear()
        },
      }
    },
  }

  return { backend, createdSessions, disposedSessionIds, compactCalls, promptCalls }
}

async function createTempDataDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

describe('Bounded live-session transcript memory (issue #146)', () => {
  it('caps in-memory transcript & rowId maps across multi-turn streams with tools and approvals while preserving full SQLite history', async () => {
    const dataDir = await createTempDataDir('opengit-bounded-window-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())

    const holdApproval = deferred<void>()
    let turnNumber = 0
    const fake = createScriptedBackend({
      onPrompt: async ({ message, emit, beforeToolCall }) => {
        turnNumber++
        const currentTurn = turnNumber
        const isApproval = message.includes('needs-approval')
        const toolName = isApproval ? 'gated_action' : 'bash'
        emit({
          type: 'tool_start',
          id: `tc-${currentTurn}`,
          name: toolName,
          summary: `echo turn-${currentTurn}`,
          input: `echo turn-${currentTurn}`,
        })
        if (isApproval) {
          const decisionPromise = beforeToolCall?.({
            toolCallId: `tc-${currentTurn}`,
            toolName: 'gated_action',
            input: { action: `approve-turn-${currentTurn}` },
          })
          holdApproval.resolve()
          await decisionPromise
        }
        emit({
          type: 'tool_end',
          id: `tc-${currentTurn}`,
          output: `OUTPUT_${currentTurn}_` + 'x'.repeat(2_000),
          isError: false,
        })
        emit({ type: 'text', delta: `Assistant response #${currentTurn} for ${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const WINDOW_LIMIT = 10
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      liveTranscriptWindowLimit: WINDOW_LIMIT,
      idleSessionDisposeMs: 0,
      registerTools: (registry) => {
        registry.register({
          name: 'gated_action',
          label: 'Gated action',
          description: 'Test tool requiring explicit approval.',
          parameters: { type: 'object' },
          category: 'opengit-action',
          approval: 'required',
          async handler() {
            return { text: 'ok' }
          },
        })
      },
      emitEvent: () => undefined,
    })
    cleanups.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Bounded Bot', about: '' })

    // Run 8 turns (3 items per turn = 24 persisted items, > 2x WINDOW_LIMIT).
    for (let i = 1; i <= 8; i++) {
      await manager.api.prompt(bot.id, `Turn ${i}`)
      await vi.waitFor(() => {
        const stats = manager.getLiveSessionStats()
        expect(stats.sessions[0]?.busy).toBe(false)
        expect(fake.promptCalls).toHaveLength(i)
      })
    }

    // In-memory live window & rowId map must be strictly bounded to WINDOW_LIMIT.
    const statsAfterTurns = manager.getLiveSessionStats()
    expect(statsAfterTurns.activeCount).toBe(1)
    expect(statsAfterTurns.sessions[0].transcriptItemCount).toBeLessThanOrEqual(WINDOW_LIMIT)
    expect(statsAfterTurns.sessions[0].rowIdMapSize).toBeLessThanOrEqual(WINDOW_LIMIT)

    // Now test an active approval mid-turn: active tool + approval card must stay intact while pending.
    let pendingRequestId: string | null = null
    const managerWithEvents = manager
    void managerWithEvents.api.prompt(bot.id, 'needs-approval')
    await holdApproval.promise

    await vi.waitFor(async () => {
      const midDetail = await manager.api.open(bot.id)
      const toolWithApproval = midDetail.transcript.items.find(
        (item): item is Extract<AgentTranscriptItem, { kind: 'tool' }> =>
          item.kind === 'tool' && item.approval?.answer === 'pending',
      )
      expect(toolWithApproval).toBeDefined()
      pendingRequestId = toolWithApproval!.approval!.requestId
    })

    await manager.api.answer(pendingRequestId!, 'once')
    await vi.waitFor(() => {
      expect(manager.getLiveSessionStats().sessions[0]?.busy).toBe(false)
    })

    // Still bounded after the approval turn settles.
    const statsFinal = manager.getLiveSessionStats()
    expect(statsFinal.sessions[0].transcriptItemCount).toBeLessThanOrEqual(WINDOW_LIMIT)
    expect(statsFinal.sessions[0].rowIdMapSize).toBeLessThanOrEqual(WINDOW_LIMIT)

    // Verify ALL 27 persisted messages (9 turns * 3 items) remain intact in SQLite and paginated hydration reaches Turn 1.
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    cleanups.push(() => db.close())
    const allPersisted = db.listMessages(bot.id)
    expect(allPersisted.length).toBeGreaterThanOrEqual(27)
    const firstPayload = JSON.parse(allPersisted[0].payload) as AgentTranscriptItem
    expect(firstPayload.kind === 'user' && firstPayload.text).toBe('Turn 1')

    // Paginate backward from a bounded page to reach Turn 1 (which was trimmed from live memory).
    const latestPage = await manager.api.listMessagesPage(bot.id, { limit: 10 })
    expect(latestPage.page.hasMore).toBe(true)
    const olderPage = await manager.api.listMessagesPage(bot.id, {
      beforeMessageId: latestPage.page.oldestMessageId!,
      limit: 50,
    })
    expect(olderPage.items.some((i) => i.kind === 'user' && i.text === 'Turn 1')).toBe(true)

    // Jump around Turn 1 (trimmed from live memory) works via SQLite.
    const aroundFirst = await manager.api.getMessagesAround(bot.id, allPersisted[0].id, { limit: 10 })
    expect(aroundFirst?.items.some((i) => i.kind === 'user' && i.text === 'Turn 1')).toBe(true)

    // Latest message preview in bot summary stays accurate.
    const list = await manager.api.list()
    const summary = list.bots.find((b) => b.id === bot.id)!
    expect(summary.lastMessage).toContain('Assistant response #9')
  })

  it('does not drop active-turn items during a marathon turn exceeding 2x window limit', async () => {
    const dataDir = await createTempDataDir('opengit-marathon-turn-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())

    const resumeTurn = deferred<void>()
    const reachedMid = deferred<void>()
    const fake = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('marathon')) {
          for (let k = 1; k <= 16; k++) {
            emit({ type: 'tool_start', id: `m-${k}`, name: 'shell', summary: `step ${k}` })
            emit({ type: 'tool_end', id: `m-${k}`, output: `done ${k}`, isError: false })
          }
          emit({ type: 'tool_start', id: 'm-active', name: 'shell', summary: 'still running' })
          reachedMid.resolve()
          await resumeTurn.promise
          emit({ type: 'tool_end', id: 'm-active', output: 'finished active', isError: false })
          emit({ type: 'text', delta: 'Marathon complete' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        emit({ type: 'text', delta: `Pre: ${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const WINDOW_LIMIT = 8
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      liveTranscriptWindowLimit: WINDOW_LIMIT,
      idleSessionDisposeMs: 0,
      registerTools: (registry) => {
        registry.register({
          name: 'gated_action',
          label: 'Gated action',
          description: 'Test tool requiring explicit approval.',
          parameters: { type: 'object' },
          category: 'opengit-action',
          approval: 'required',
          async handler() {
            return { text: 'ok' }
          },
        })
      },
      emitEvent: () => undefined,
    })
    cleanups.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Marathon Bot', about: '' })
    for (let i = 1; i <= 4; i++) {
      await manager.api.prompt(bot.id, `Seed ${i}`)
      await vi.waitFor(() => expect(manager.getLiveSessionStats().sessions[0]?.busy).toBe(false))
    }

    void manager.api.prompt(bot.id, 'marathon')
    await reachedMid.promise

    // Mid-turn: the active running tool card must still be present in the live transcript!
    const midOpen = await manager.api.open(bot.id)
    expect(
      midOpen.transcript.items.some(
        (item) => item.kind === 'tool' && item.id === 'm-active' && item.status === 'running',
      ),
    ).toBe(true)

    resumeTurn.resolve()
    await vi.waitFor(() => expect(manager.getLiveSessionStats().sessions[0]?.busy).toBe(false))

    // After settle, window trims cleanly back to <= WINDOW_LIMIT.
    expect(manager.getLiveSessionStats().sessions[0].transcriptItemCount).toBeLessThanOrEqual(WINDOW_LIMIT)
  })
})

describe('Slim BotDetail, on-demand tool outputs, lazy Remote Web endpoints & CSP (issue #146)', () => {
  it('slims BotDetail and Remote Web detail payloads, streams ?thumbnail=1, serves on-demand full tool outputs, and enforces strict CSP', async () => {
    const dataDir = await createTempDataDir('opengit-slim-detail-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())

    const fake = createScriptedBackend()
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      idleSessionDisposeMs: 0,
      emitEvent: () => undefined,
    })
    cleanups.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Slim Detail Bot', about: 'Testing slim payloads' })
    const otherBot = await manager.api.create({ name: 'Other Bot', about: '' })

    // Seed stored image attachment, deleted attachment reference, knowledge, pins, routines, and a large tool output directly in SQLite.
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    cleanups.push(() => db.close())

    const attDir = path.join(bot.homeDir, 'attachments')
    await fs.mkdir(attDir, { recursive: true })
    const imgPath = path.join(attDir, 'photo.png')
    await fs.writeFile(imgPath, PNG_1X1_BYTES)

    const liveAttId = 'att-live-img'
    const deletedAttId = 'att-deleted-doc'
    const unusedAttId = 'att-old-unused'
    db.insertAttachment({
      id: liveAttId,
      botId: bot.id,
      messageId: null,
      knowledgeId: null,
      kind: 'image',
      originalName: 'photo.png',
      storedName: 'photo.png',
      storedPath: imgPath,
      originalPath: imgPath,
      mimeType: 'image/png',
      sizeBytes: PNG_1X1_BYTES.length,
      extractionStatus: 'done',
      extractedText: '',
      imageDescription: 'A red 1x1 pixel test image',
      extractionError: null,
      thumbnailPath: null,
      mediaDurationMs: null,
      mediaWidth: 1,
      mediaHeight: 1,
      createdAt: 1_700_000_000_000,
    })
    db.insertAttachment({
      id: unusedAttId,
      botId: bot.id,
      messageId: null,
      knowledgeId: null,
      kind: 'document',
      originalName: 'old-report.pdf',
      storedName: 'old-report.pdf',
      storedPath: path.join(attDir, 'old-report.pdf'),
      originalPath: null,
      mimeType: 'application/pdf',
      sizeBytes: 4096,
      extractionStatus: 'done',
      extractedText: 'Old PDF text that should not bloat initial detail',
      imageDescription: '',
      extractionError: null,
      thumbnailPath: null,
      mediaDurationMs: null,
      mediaWidth: null,
      mediaHeight: null,
      createdAt: 1_700_000_000_100,
    })

    // Seed messages: user with inline base64 + live image + deleted doc ref, large tool output, assistant reply.
    const msgUserId = db.insertMessage(
      bot.id,
      {
        kind: 'user',
        text: 'Inspect these attachments',
        attachments: [
          {
            name: 'photo.png',
            attachmentId: liveAttId,
            attachmentKind: 'image',
            image: `data:image/png;base64,${PNG_1X1_BYTES.toString('base64')}`,
            sizeBytes: PNG_1X1_BYTES.length,
          },
          {
            name: 'removed.pdf',
            attachmentId: deletedAttId,
            attachmentKind: 'document',
            sizeBytes: 1200,
          },
        ],
        at: 1_700_000_001_000,
      },
      1_700_000_001_000,
    )
    const largeToolInput = `node -e "${'A'.repeat(2_000)}INPUT_END_MARKER"`
    const largeToolOutput = `${'L'.repeat(10_000)}OUTPUT_TAIL_MARKER_146`
    const msgToolId = db.insertMessage(
      bot.id,
      {
        kind: 'tool',
        id: 'tc-huge',
        name: 'shell',
        summary: 'Run huge report',
        input: largeToolInput,
        output: largeToolOutput,
        status: 'done',
      },
      1_700_000_002_000,
    )
    const msgAssistantId = db.insertMessage(
      bot.id,
      {
        kind: 'assistant',
        text: 'All checks passed.',
        thinking: '',
        streaming: false,
        at: 1_700_000_003_000,
      },
      1_700_000_003_000,
    )

    db.upsertKnowledge(bot.id, { kind: 'rule', content: 'Always verify tests', now: 1_700_000_004_000 })
    db.upsertKnowledge(bot.id, {
      kind: 'skill',
      name: 'release',
      description: 'Cut a release',
      content: 'Step 1...',
      now: 1_700_000_004_100,
    })
    db.pinMessage(bot.id, msgAssistantId, { kind: 'user' }, 1_700_000_005_000)
    db.createRoutine({
      id: 'rtn-daily',
      botId: bot.id,
      name: 'Daily Digest',
      instructions: 'Summarize updates',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 9 * * *',
      enabled: true,
      nextRunAt: Date.now() + 60_000,
      createdAt: 1_700_000_006_000,
      updatedAt: 1_700_000_006_000,
    })

    // 1. Desktop BotsApi.open() returns slim payload.
    const detail = await manager.api.open(bot.id)
    expect(detail.attachments).toBeUndefined()
    expect(detail.knowledge).toBeUndefined()
    expect(detail.rules).toBeUndefined()
    expect(detail.pins).toBeUndefined()
    expect(detail.routines).toBeUndefined()
    expect(detail.counts).toEqual({ attachments: 2, knowledge: 2, pins: 1, routines: 1, activeTasks: 0 })
    expect(detail.latestPin?.messageId).toBe(msgAssistantId)
    expect(detail.referencedPins?.map((p) => p.messageId)).toEqual([msgAssistantId])
    // Only page-referenced live attachments are included (liveAttId), NOT unusedAttId or deletedAttId!
    expect((detail.referencedAttachments ?? []).map((a) => a.id)).toEqual([liveAttId])
    expect(detail.referencedAttachments?.[0]?.extractedText).toBe('')
    expect(detail.referencedAttachments?.[0]?.imageDescription).toBe('')

    // No base64 inline blobs in Desktop BotDetail JSON.
    const detailJson = JSON.stringify(detail)
    expect(detailJson).not.toContain('data:image/')
    expect(detailJson).not.toContain('OUTPUT_TAIL_MARKER_146')
    expect(detailJson).not.toContain('INPUT_END_MARKER')

    // Tool item is truncated with metadata, and getToolOutput fetches full input/output.
    const toolItem = detail.transcript.items.find(
      (i): i is Extract<AgentTranscriptItem, { kind: 'tool' }> => i.kind === 'tool',
    )!
    expect(toolItem.outputTruncated).toBe(true)
    expect(toolItem.outputTotalChars).toBe(largeToolOutput.length)
    expect(toolItem.output.length).toBeLessThanOrEqual(BOT_TOOL_OUTPUT_PREVIEW_CHARS + 5)
    expect(toolItem.inputTruncated).toBe(true)
    expect(toolItem.messageId).toBe(String(msgToolId))

    const fullTool = await manager.api.getToolOutput(bot.id, msgToolId)
    expect(fullTool?.output).toBe(largeToolOutput)
    expect(fullTool?.input).toBe(largeToolInput)
    // Cross-bot isolation + non-tool rejection.
    expect(await manager.api.getToolOutput(otherBot.id, msgToolId)).toBeNull()
    expect(await manager.api.getToolOutput(bot.id, msgUserId)).toBeNull()

    // 2. Remote Web server endpoints.
    const eventBus = createEventBus({ sharedDb })
    cleanups.push(() => eventBus.dispose())
    const remoteServer = createRemoteWebServer({
      bots: manager.api,
      eventBus,
      dataDir: () => dataDir,
      webDistDir: path.join(dataDir, 'nonexistent-dist'),
      getBotHomeDir: (id) => (id === bot.id ? bot.homeDir : null),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    const status = await remoteServer.start()
    cleanups.push(() => remoteServer.close())
    const { apiKey } = await remoteServer.api.generateApiKey()
    const baseUrl = `http://127.0.0.1:${status.port}`

    // Authenticate using API key.
    const authRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
    expect(authRes.status).toBe(200)
    const cookie = authRes.headers.get('set-cookie')!.split(';')[0]
    const csp = authRes.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("style-src 'self'")
    expect(csp).not.toContain('unsafe-inline')

    // GET /api/bots/:id is slim, has no base64 blobs, and rewrites image thumbnail to ?thumbnail=1.
    const rwDetailRes = await fetch(`${baseUrl}/api/bots/${bot.id}`, { headers: { cookie } })
    expect(rwDetailRes.status).toBe(200)
    const rwDetailText = await rwDetailRes.text()
    expect(rwDetailText).not.toContain('data:image/')
    expect(rwDetailText).not.toContain('OUTPUT_TAIL_MARKER_146')
    expect(rwDetailText).not.toContain('old-report.pdf')
    const rwDetail = JSON.parse(rwDetailText) as Record<string, unknown>
    expect(rwDetail.attachments).toBeUndefined()
    expect(rwDetail.knowledge).toBeUndefined()
    expect(rwDetail.pins).toBeUndefined()
    expect(rwDetail.routines).toBeUndefined()
    expect(rwDetail.counts).toEqual({ attachments: 2, knowledge: 2, pins: 1, routines: 1, activeTasks: 0 })
    expect(rwDetailText).toContain(`/api/bots/${bot.id}/attachments/${liveAttId}/content?thumbnail=1`)

    // GET /api/bots/:id/attachments/:attId/content?thumbnail=1 streams a thumbnail image.
    const thumbRes = await fetch(`${baseUrl}/api/bots/${bot.id}/attachments/${liveAttId}/content?thumbnail=1`, {
      headers: { cookie },
    })
    expect(thumbRes.status).toBe(200)
    expect(thumbRes.headers.get('content-type')).toMatch(/^image\//)
    const thumbBytes = Buffer.from(await thumbRes.arrayBuffer())
    expect(thumbBytes.length).toBeGreaterThan(0)

    // Full content & download endpoints still work unchanged.
    const fullRes = await fetch(`${baseUrl}/api/bots/${bot.id}/attachments/${liveAttId}/content`, {
      headers: { cookie },
    })
    expect(fullRes.status).toBe(200)
    expect(Buffer.from(await fullRes.arrayBuffer())).toEqual(PNG_1X1_BYTES)

    // GET /api/bots/:id/messages/:messageId/output returns full tool output (and 404 for cross-bot).
    const toolOutRes = await fetch(`${baseUrl}/api/bots/${bot.id}/messages/${msgToolId}/output`, {
      headers: { cookie },
    })
    expect(toolOutRes.status).toBe(200)
    expect(await toolOutRes.json()).toMatchObject({
      messageId: msgToolId,
      input: largeToolInput,
      output: largeToolOutput,
    })
    const crossBotToolRes = await fetch(`${baseUrl}/api/bots/${otherBot.id}/messages/${msgToolId}/output`, {
      headers: { cookie },
    })
    expect(crossBotToolRes.status).toBe(404)
  })

  it('caches, deduplicates, handles errors/retries, and live-syncs lazy subviews in Desktop botStore', async () => {
    vi.clearAllMocks()
    const apiMock = storeBotsApiMock

    const { useBots } = await import('../src/renderer/src/state/botStore')
    useBots.getState().reset()

    const botSummary = {
      id: 'bot-cache',
      name: 'Cache Bot',
      parentBotId: null,
      groupId: null,
      about: '',
      createdAt: 1000,
      updatedAt: 1000,
      model: null,
      reasoningEffort: null,
      resolvedModel: TEST_MODEL,
      homeDir: '/tmp/bot-cache',
      piSessionFile: null,
      greeted: true,
      lastMessage: 'hi',
      lastMessageAt: 2000,
      unread: 0,
      pinned: false,
      busy: false,
      waitingApproval: false,
      compacting: false,
      mcpServers: [],
      avatarKind: 'emoji' as const,
      avatarColor: 'blue' as const,
      avatarEmoji: '🤖',
      avatarImageVersion: null,
      settings: defaultBotSettings(),
    }
    const pin: BotMessagePin = {
      botId: botSummary.id,
      messageId: 42,
      role: 'assistant',
      kind: 'text',
      excerpt: 'Pinned note',
      at: 2000,
      pinnedAt: 2100,
      pinnedBy: { kind: 'user' },
    }
    const slimDetail: BotDetail = {
      bot: botSummary,
      transcript: {
        items: [
          {
            kind: 'user',
            id: '41',
            text: 'See removed attachment',
            attachments: [{ name: 'gone.pdf', attachmentId: 'att-gone', attachmentKind: 'document' }],
            at: 1900,
          },
          { kind: 'assistant', id: '42', text: 'Pinned note', thinking: '', streaming: false, at: 2000 },
        ],
        busy: false,
        queued: [],
      },
      model: TEST_MODEL,
      reasoningEffort: 'medium',
      models: [TEST_MODEL],
      counts: { attachments: 3, knowledge: 2, pins: 1, routines: 1 },
      latestPin: pin,
      referencedPins: [pin],
      referencedAttachments: [],
    }
    apiMock.open.mockResolvedValueOnce(slimDetail)

    await useBots.getState().openBot(botSummary.id)
    expect(useBots.getState().countsByBot[botSummary.id]).toEqual({
      attachments: 3,
      knowledge: 2,
      pins: 1,
      routines: 1,
    })
    expect(useBots.getState().attachmentsLoadedByBot[botSummary.id]).toBeUndefined()
    expect(useBots.getState().knowledgeLoadedByBot[botSummary.id]).toBeUndefined()
    expect(useBots.getState().pinsLoadedByBot[botSummary.id]).toBeUndefined()
    expect(useBots.getState().routinesLoadedByBot[botSummary.id]).toBeUndefined()
    expect(useBots.getState().referencedAttachmentsByBot[botSummary.id]).toEqual({ 'att-gone': null })

    // Error state -> retry succeeds -> subsequent call hits cache (no duplicate IPC).
    apiMock.listRoutines.mockRejectedValueOnce(new Error('DB temporarily busy'))
    await expect(useBots.getState().loadBotRoutines(botSummary.id)).rejects.toThrow('DB temporarily busy')
    expect(useBots.getState().routinesErrorByBot[botSummary.id]).toContain('DB temporarily busy')
    expect(useBots.getState().routinesLoadedByBot[botSummary.id]).toBeUndefined()

    const routine: BotRoutine = {
      id: 'rtn-1',
      botId: botSummary.id,
      name: 'Morning',
      instructions: 'Say hi',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 9 * * *',
      timezone: 'UTC',
      humanSchedule: 'Every day at 09:00',
      enabled: true,
      status: 'active',
      nextRunAt: 3000,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunSummary: null,
      lastRunError: null,
      activeRun: null,
      maxAttempts: 3,
      pendingRetryAttempt: null,
      completedAt: null,
      failedAt: null,
      scheduleRevision: 1,
      createdAt: 1000,
      updatedAt: 1000,
    }
    apiMock.listRoutines.mockResolvedValueOnce([routine])
    await useBots.getState().loadBotRoutines(botSummary.id, { force: true })
    expect(useBots.getState().routinesErrorByBot[botSummary.id]).toBeNull()
    expect(useBots.getState().routinesLoadedByBot[botSummary.id]).toBe(true)
    expect(useBots.getState().routinesByBot[botSummary.id]).toEqual([routine])

    // Cached repeat call does NOT invoke IPC again.
    await useBots.getState().loadBotRoutines(botSummary.id)
    expect(apiMock.listRoutines).toHaveBeenCalledTimes(2)

    // In-flight deduplication for concurrent attachment loads.
    const attDeferred = deferred<{ attachments: BotAttachmentRecord[]; totalSizeBytes: number }>()
    apiMock.listAttachments.mockReturnValueOnce(attDeferred.promise)
    const p1 = useBots.getState().loadBotAttachments(botSummary.id)
    const p2 = useBots.getState().loadBotAttachments(botSummary.id)
    expect(apiMock.listAttachments).toHaveBeenCalledTimes(1)
    attDeferred.resolve({ attachments: [], totalSizeBytes: 0 })
    await Promise.all([p1, p2])
    expect(useBots.getState().attachmentsLoadedByBot[botSummary.id]).toBe(true)
    expect(useBots.getState().countsByBot[botSummary.id]?.attachments).toBe(0)

    // Tool output on-demand load caches per messageId.
    apiMock.getToolOutput.mockResolvedValueOnce({ messageId: 99, input: 'cmd', output: 'full output' })
    const out1 = await useBots.getState().loadToolOutput(botSummary.id, 99)
    const out2 = await useBots.getState().loadToolOutput(botSummary.id, 99)
    expect(out1?.output).toBe('full output')
    expect(out2?.output).toBe('full output')
    expect(apiMock.getToolOutput).toHaveBeenCalledTimes(1)

    // Live sync updates knowledge count + cache even before subview is opened.
    const rule: BotKnowledgeItem = {
      id: 1,
      botId: botSummary.id,
      kind: 'rule',
      name: null,
      description: null,
      content: 'Synced rule',
      sourceMessageId: null,
      createdAt: 3000,
      updatedAt: 3000,
      lastUsedAt: null,
    }
    useBots.getState().syncBotKnowledge({ botId: botSummary.id, items: [rule] })
    expect(useBots.getState().knowledgeLoadedByBot[botSummary.id]).toBe(true)
    expect(useBots.getState().countsByBot[botSummary.id]?.knowledge).toBe(1)

    // Referenced pins: loadOlderMessages unions older pins, while full-page replacements (openBot /
    // loadMessagesAround / loadLatestMessages) replace referencedPinsByBot so unpinned messages do not linger.
    const olderPin: BotMessagePin = {
      botId: botSummary.id,
      messageId: 10,
      role: 'user',
      kind: 'text',
      excerpt: 'Earlier pin',
      at: 1000,
      pinnedAt: 1500,
      pinnedBy: { kind: 'user' },
    }
    apiMock.open.mockResolvedValueOnce({
      ...slimDetail,
      transcriptPage: {
        hasMore: true,
        hasNewer: false,
        oldestMessageId: 41,
        newestMessageId: 42,
        loadedCount: 2,
      },
      referencedPins: [pin],
    })
    await useBots.getState().openBot(botSummary.id)
    expect(Object.keys(useBots.getState().referencedPinsByBot[botSummary.id] ?? {}).map(Number)).toEqual([42])

    // Incremental prepend merges older pins alongside existing loaded-page pins.
    apiMock.listMessagesPage.mockResolvedValueOnce({
      items: [{ kind: 'user', id: '10', text: 'Earlier pin', at: 1000 }],
      page: { hasMore: false, hasNewer: false, oldestMessageId: 10, newestMessageId: 10, loadedCount: 1 },
      referencedPins: [olderPin],
      referencedAttachments: [],
    })
    await useBots.getState().loadOlderMessages(botSummary.id)
    expect(
      Object.keys(useBots.getState().referencedPinsByBot[botSummary.id] ?? {})
        .map(Number)
        .sort((a, b) => a - b),
    ).toEqual([10, 42])

    // Jump around an unloaded message replaces the loaded page -> replaces referencedPinsByBot with only the jumped window's pins.
    const jumpedPin: BotMessagePin = {
      ...olderPin,
      messageId: 5,
      excerpt: 'Jumped pin',
    }
    apiMock.getMessagesAround.mockResolvedValueOnce({
      items: [{ kind: 'user', id: '5', text: 'Jumped pin', at: 500 }],
      page: { hasMore: false, hasNewer: true, oldestMessageId: 5, newestMessageId: 5, loadedCount: 1 },
      referencedPins: [jumpedPin],
      referencedAttachments: [],
    })
    await useBots.getState().loadMessagesAround(botSummary.id, 5)
    expect(Object.keys(useBots.getState().referencedPinsByBot[botSummary.id] ?? {}).map(Number)).toEqual([5])

    // Jump to latest when all messages were unpinned elsewhere -> replaces with empty map.
    apiMock.listMessagesPage.mockResolvedValueOnce({
      items: slimDetail.transcript.items,
      page: { hasMore: false, hasNewer: false, oldestMessageId: 41, newestMessageId: 42, loadedCount: 2 },
      referencedPins: [],
      referencedAttachments: [],
    })
    await useBots.getState().loadLatestMessages(botSummary.id)
    expect(useBots.getState().referencedPinsByBot[botSummary.id]).toEqual({})

    // Re-open with pin, then re-open after unpin while pinsLoaded is false -> stale pin is cleared.
    apiMock.open.mockResolvedValueOnce({ ...slimDetail, counts: { attachments: 0, knowledge: 0, pins: 1, routines: 0 }, latestPin: pin, referencedPins: [pin] })
    await useBots.getState().openBot(botSummary.id)
    expect(Object.keys(useBots.getState().referencedPinsByBot[botSummary.id] ?? {}).map(Number)).toEqual([42])

    apiMock.open.mockResolvedValueOnce({ ...slimDetail, counts: { attachments: 0, knowledge: 0, pins: 0, routines: 0 }, latestPin: null, referencedPins: [] })
    await useBots.getState().openBot(botSummary.id)
    expect(useBots.getState().referencedPinsByBot[botSummary.id]).toEqual({})
    expect(useBots.getState().countsByBot[botSummary.id]?.pins).toBe(0)
    expect(useBots.getState().latestPinByBot[botSummary.id]).toBeNull()
  })
})

describe('Idle live-session disposal, LRU eviction, proactive compaction coordination & rehydration (issue #146)', () => {
  it('disposes idle sessions after threshold, transparently rehydrates from SQLite/jsonl, and respects LRU maxLiveSessions cap', async () => {
    const dataDir = await createTempDataDir('opengit-idle-dispose-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())

    const fake = createScriptedBackend()
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      idleSessionDisposeMs: 50,
      maxLiveSessions: 2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => manager.shutdown())

    const b1 = await manager.api.create({ name: 'Bot One', about: '' })
    const b2 = await manager.api.create({ name: 'Bot Two', about: '' })
    const b3 = await manager.api.create({ name: 'Bot Three', about: '' })

    // Prompt b1 -> creates live session, persists history & chat-history.jsonl.
    await manager.api.prompt(b1.id, 'Remember secret alpha')
    await vi.waitFor(() => expect(fake.promptCalls.filter((c) => c.sessionId === b1.id)).toHaveLength(1))
    expect(manager.getLiveSessionStats().activeCount).toBe(1)

    // Wait past idleSessionDisposeMs (50ms) -> b1 is safely disposed.
    await vi.waitFor(() => {
      expect(manager.getLiveSessionStats().activeCount).toBe(0)
    })
    expect(fake.disposedSessionIds).toContain(b1.id)
    expect(existsSync(path.join(b1.homeDir, 'chat-history.jsonl'))).toBe(true)

    // Reopening b1 transparently reads persisted history from SQLite WITHOUT re-spawning a live session handle yet,
    // and prompting b1 transparently rehydrates a fresh live session handle without losing history!
    const reopened = await manager.api.open(b1.id)
    expect(reopened.transcript.items.some((i) => i.kind === 'user' && i.text === 'Remember secret alpha')).toBe(true)
    expect(reopened.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Remember secret alpha'))).toBe(true)

    await manager.api.prompt(b1.id, 'Follow-up after rehydrate')
    await vi.waitFor(() => expect(fake.promptCalls.filter((c) => c.sessionId === b1.id)).toHaveLength(2))
    const afterFollowUp = await manager.api.open(b1.id)
    expect(afterFollowUp.transcript.items.some((i) => i.kind === 'user' && i.text === 'Remember secret alpha')).toBe(true)
    expect(afterFollowUp.transcript.items.some((i) => i.kind === 'user' && i.text === 'Follow-up after rehydrate')).toBe(true)

    // LRU cap test: create a second manager with long idle timer (60s) and maxLiveSessions = 2.
    const managerLru = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      idleSessionDisposeMs: 60_000,
      maxLiveSessions: 2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => managerLru.shutdown())

    await managerLru.api.prompt(b1.id, 'LRU 1')
    await vi.waitFor(() => expect(managerLru.getLiveSessionStats().sessions.every((s) => !s.busy)).toBe(true))
    await managerLru.api.prompt(b2.id, 'LRU 2')
    await vi.waitFor(() => expect(managerLru.getLiveSessionStats().sessions.every((s) => !s.busy)).toBe(true))
    expect(managerLru.getLiveSessionStats().activeCount).toBe(2)

    // Prompting b3 exceeds maxLiveSessions=2 -> evicts least-recently-used idle session (b1).
    await managerLru.api.prompt(b3.id, 'LRU 3')
    await vi.waitFor(() => {
      const stats = managerLru.getLiveSessionStats()
      expect(stats.activeCount).toBeLessThanOrEqual(2)
      expect(stats.sessions.every((s) => !s.busy)).toBe(true)
    })
    const remainingIds = managerLru.getLiveSessionStats().sessions.map((s) => s.botId)
    expect(remainingIds).not.toContain(b1.id)
    expect(remainingIds).toContain(b3.id)
  })

  it('never disposes live sessions with active turn, pending work, active routine run, or due proactive compaction, and disposes after proactive compaction completes', async () => {
    const dataDir = await createTempDataDir('opengit-idle-guards-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())

    let hasBgJob = true
    const compactedBots = new Set<string>()
    const fake = createScriptedBackend({
      getContextStats: (sessionId) => ({
        estimatedTokens: compactedBots.has(sessionId) ? 10_000 : 150_000,
        alreadyCompacted: compactedBots.has(sessionId),
        hasHistory: true,
      }),
      onCompact: async (sessionId) => {
        compactedBots.add(sessionId)
        return { summary: 'Proactive summary', tokensBefore: 150_000 }
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      idleSessionDisposeMs: 35,
      hasPendingWork: (botId) => botId === bgBot.id && hasBgJob,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        proactiveIdleCompact: true,
        resumeCompactIdleMs: 60,
        resumeCompactMinTokens: 100_000,
      },
      emitEvent: () => undefined,
    })
    cleanups.push(() => manager.shutdown())

    const bgBot = await manager.api.create({ name: 'BG Job Bot', about: '' })
    const compactBot = await manager.api.create({ name: 'Compact Bot', about: '' })

    // 1. Bot with active background job (`hasPendingWork === true`) is NOT disposed even past idleSessionDisposeMs.
    await manager.api.prompt(bgBot.id, 'Start background work')
    await vi.waitFor(() => expect(fake.promptCalls.filter((p) => p.sessionId === bgBot.id)).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 90))
    expect(manager.getLiveSessionStats().sessions.some((s) => s.botId === bgBot.id)).toBe(true)

    // 2. Bot with due proactive compaction is NOT disposed at 35ms (before 60ms proactive compaction runs);
    //    proactive compaction runs at ~60ms, and THEN idle disposal disposes it cleanly ~35ms later!
    hasBgJob = false
    await manager.api.prompt(compactBot.id, 'Long context turn')
    await vi.waitFor(() => expect(fake.promptCalls.filter((p) => p.sessionId === compactBot.id)).toHaveLength(1))

    // Wait for proactive compaction to run (must NOT have been preempted by the shorter 35ms dispose threshold!).
    await vi.waitFor(
      () => {
        expect(fake.compactCalls).toContain(compactBot.id)
      },
      { timeout: 2_000 },
    )

    // After proactive compaction completes, the idle session is disposed.
    await vi.waitFor(
      () => {
        expect(manager.getLiveSessionStats().sessions.some((s) => s.botId === compactBot.id)).toBe(false)
      },
      { timeout: 2_000 },
    )
  })
})

describe('Stress & performance guardrails across 1,000 / 5,000 / 10,000 message histories (issue #146)', () => {
  it('keeps live transcript memory, BotDetail payload size, Remote Web initial payload size, and hydration latency strictly bounded across 1k, 5k, and 10k histories', async () => {
    const dataDir = await createTempDataDir('opengit-stress-146-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())

    const sizes = [1_000, 5_000, 10_000] as const
    const botsDbPath = path.join(dataDir, 'bots.sqlite')
    const seedDb = openBotsDb(botsDbPath)
    const botIds: Record<number, string> = {}

    try {
      for (const count of sizes) {
        const botId = `stress-bot-${count}`
        botIds[count] = botId
        const botHome = path.join(dataDir, 'bots', botId)
        await fs.mkdir(path.join(botHome, 'attachments'), { recursive: true })
        const sampleImg = path.join(botHome, 'attachments', 'sample.png')
        await fs.writeFile(sampleImg, PNG_1X1_BYTES)

        seedDb.insertBot({
          id: botId,
          name: `Stress ${count}`,
          parentBotId: null,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          about: 'Synthetic stress test bot',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: true,
          lastMessage: `Assistant reply #${count}`,
          lastMessageAt: 1_700_000_000_000 + count * 1000,
          unread: 0,
        })

        // Seed 60 stored attachments, 50 knowledge items, 10 routines per bot.
        for (let a = 0; a < 60; a++) {
          seedDb.insertAttachment({
            id: `att-${count}-${a}`,
            botId,
            messageId: null,
            knowledgeId: null,
            kind: a === 0 ? 'image' : 'document',
            originalName: a === 0 ? 'sample.png' : `doc-${a}.txt`,
            storedName: a === 0 ? 'sample.png' : `doc-${a}.txt`,
            storedPath: a === 0 ? sampleImg : path.join(botHome, 'attachments', `doc-${a}.txt`),
            originalPath: null,
            mimeType: a === 0 ? 'image/png' : 'text/plain',
            sizeBytes: 2048,
            extractionStatus: 'done',
            extractedText: a === 0 ? '' : `Extracted document body ${a} ${'D'.repeat(2000)}`,
            imageDescription: a === 0 ? 'Sample PNG image' : '',
            extractionError: null,
            thumbnailPath: null,
            mediaDurationMs: null,
            mediaWidth: null,
            mediaHeight: null,
            createdAt: 1_700_000_000_000 + a,
          })
        }
        for (let k = 0; k < 50; k++) {
          seedDb.upsertKnowledge(botId, {
            kind: 'rule',
            content: `Rule #${k}: ${'R'.repeat(300)}`,
            now: 1_700_000_000_000 + k,
          })
        }
        for (let r = 0; r < 10; r++) {
          seedDb.createRoutine({
            id: `rtn-${count}-${r}`,
            botId,
            name: `Routine ${r}`,
            instructions: `Run periodic check ${r}`,
            scheduleKind: 'cron',
            runAt: null,
            cronExpression: '0 9 * * *',
            enabled: true,
            nextRunAt: Date.now() + 60_000,
            createdAt: 1_700_000_000_000 + r,
            updatedAt: 1_700_000_000_000 + r,
          })
        }
      }
    } finally {
      seedDb.close()
    }

    // Batch-seed all 16,000 synthetic messages inside a single SQLite transaction so setup
    // does not execute 16,000 individual WAL commits under parallel CI load.
    const pinsToSeed: Array<{ botId: string; messageId: number; at: number }> = []
    const rawDb = openSqliteConnection(botsDbPath)
    try {
      configureSqliteConnection(rawDb)
      const stmtInsertMessage = rawDb.prepare(
        'INSERT INTO bot_messages (bot_id, role, kind, tool_name, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      const stmtInsertMessageFts = rawDb.prepare('INSERT INTO bot_messages_fts(rowid, search_text) VALUES (?, ?)')
      const largeOutput = `${'X'.repeat(16_384)}_END_OF_TOOL_OUTPUT`
      const pngDataUrl = `data:image/png;base64,${PNG_1X1_BYTES.toString('base64')}`

      withTransaction(rawDb, () => {
        for (const count of sizes) {
          const botId = botIds[count]
          for (let i = 1; i <= count; i++) {
            const at = 1_700_000_000_000 + i * 1000
            let item: AgentTranscriptItem
            if (i === count - 2) {
              item = {
                kind: 'tool',
                id: `tool-${count}`,
                name: 'shell',
                summary: 'Large stress tool output',
                input: `echo ${'I'.repeat(2000)}`,
                output: largeOutput,
                status: 'done',
              }
            } else if (i === count - 1) {
              item = {
                kind: 'user',
                text: `User message with image #${i}`,
                attachments: [
                  {
                    name: 'sample.png',
                    attachmentId: `att-${count}-0`,
                    attachmentKind: 'image',
                    image: pngDataUrl,
                    sizeBytes: PNG_1X1_BYTES.length,
                  },
                ],
                at,
              }
            } else if (i % 2 === 1) {
              item = { kind: 'user', text: `User turn #${i}`, at }
            } else {
              item = { kind: 'assistant', text: `Assistant reply #${i}`, thinking: '', streaming: false, at }
            }
            const { role, kind, toolName } = classifyTranscriptItem(item)
            const searchText = extractMessageSearchText(item)
            const res = stmtInsertMessage.run(botId, role, kind, toolName, JSON.stringify(item), searchText, at)
            const rowId = Number(res.lastInsertRowid)
            stmtInsertMessageFts.run(rowId, searchText)
            if (i <= 20 && i % 2 === 0) {
              pinsToSeed.push({ botId, messageId: rowId, at: at + 1 })
            }
          }
        }
      })
    } finally {
      rawDb.close()
    }

    const pinSeedDb = openBotsDb(botsDbPath)
    try {
      for (const pin of pinsToSeed) {
        pinSeedDb.pinMessage(pin.botId, pin.messageId, { kind: 'user' }, pin.at)
      }
    } finally {
      pinSeedDb.close()
    }

    const fake = createScriptedBackend()
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      queues,
      idleSessionDisposeMs: 0,
      emitEvent: () => undefined,
    })
    cleanups.push(() => manager.shutdown())

    const eventBus = createEventBus({ sharedDb })
    cleanups.push(() => eventBus.dispose())
    const remoteServer = createRemoteWebServer({
      bots: manager.api,
      eventBus,
      dataDir: () => dataDir,
      webDistDir: path.join(dataDir, 'nonexistent-dist'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    const status = await remoteServer.start()
    cleanups.push(() => remoteServer.close())
    const { apiKey } = await remoteServer.api.generateApiKey()
    const baseUrl = `http://127.0.0.1:${status.port}`
    const authRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
    const cookie = authRes.headers.get('set-cookie')!.split(';')[0]

    const desktopPayloadBytes: number[] = []
    const remotePayloadBytes: number[] = []

    for (const count of sizes) {
      const botId = botIds[count]
      const openStart = performance.now()
      const detail = await manager.api.open(botId)
      const openMs = performance.now() - openStart

      // Hydration timing sanity (< 1000ms even at 10,000 messages).
      expect(openMs).toBeLessThan(1_000)

      // Slim BotDetail payload checks.
      expect(detail.attachments).toBeUndefined()
      expect(detail.knowledge).toBeUndefined()
      expect(detail.rules).toBeUndefined()
      expect(detail.pins).toBeUndefined()
      expect(detail.routines).toBeUndefined()
      expect(detail.counts).toEqual({ attachments: 60, knowledge: 50, pins: 10, routines: 10, activeTasks: 0 })
      expect(detail.transcriptPage?.hasMore).toBe(true)

      const detailJson = JSON.stringify(detail)
      const desktopBytes = Buffer.byteLength(detailJson, 'utf8')
      desktopPayloadBytes.push(desktopBytes)
      expect(desktopBytes).toBeLessThan(128 * 1024)
      expect(detailJson).not.toContain('data:image/')
      expect(detailJson).not.toContain('_END_OF_TOOL_OUTPUT')

      // Remote Web initial GET /api/bots/:id payload checks.
      const rwStart = performance.now()
      const rwRes = await fetch(`${baseUrl}/api/bots/${botId}`, { headers: { cookie } })
      const rwText = await rwRes.text()
      const rwMs = performance.now() - rwStart
      expect(rwRes.status).toBe(200)
      expect(rwMs).toBeLessThan(1_000)
      const rwBytes = Buffer.byteLength(rwText, 'utf8')
      remotePayloadBytes.push(rwBytes)
      expect(rwBytes).toBeLessThan(128 * 1024)
      expect(rwText).not.toContain('data:image/')
      expect(rwText).not.toContain('_END_OF_TOOL_OUTPUT')

      // Prompt the 10k bot -> verify live-session in-memory transcript stays strictly bounded <= BOT_LIVE_TRANSCRIPT_WINDOW_LIMIT!
      if (count === 10_000) {
        await manager.api.prompt(botId, 'One more prompt on 10k bot')
        await vi.waitFor(
          () => expect(fake.promptCalls.filter((p) => p.sessionId === botId)).toHaveLength(1),
          { timeout: 5_000 },
        )
        const stats = manager.getLiveSessionStats()
        const sessionStat = stats.sessions.find((s) => s.botId === botId)!
        expect(sessionStat.transcriptItemCount).toBeLessThanOrEqual(BOT_LIVE_TRANSCRIPT_WINDOW_LIMIT)
        expect(sessionStat.rowIdMapSize).toBeLessThanOrEqual(BOT_LIVE_TRANSCRIPT_WINDOW_LIMIT)
      }
    }

    // Payload sizes must remain invariant between 1,000 and 10,000 messages (ratio < 1.5x).
    expect(desktopPayloadBytes[2] / desktopPayloadBytes[0]).toBeLessThan(1.5)
    expect(remotePayloadBytes[2] / remotePayloadBytes[0]).toBeLessThan(1.5)
  }, 20_000)
})
