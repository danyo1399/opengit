import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentChatEvent,
  AgentModelInfo,
  MessageOrigin,
} from '../src/shared/agentChat'
import {
  BOT_CHAT_HISTORY_FILENAME,
  BOT_INBOX_QUEUE_NAME,
  botInboxPartitionKey,
  formatQueuedOriginLabel,
  type BotInboxItem,
} from '../src/shared/bots'
import { sanitizeBotSummaryForWeb, sanitizeChatEventForWeb, sanitizeTranscriptForWeb } from '../src/shared/remoteWeb'
import { DEFAULT_BOTS_SETTINGS, DEFAULT_SETTINGS } from '../src/shared/settings'
import type { AppEvents } from '../src/shared/types'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import {
  BOT_BACKGROUND_WAKE_QUEUE,
  createBotBackgroundJobsService,
  type BotBackgroundWakeItem,
} from '../src/main/botBackgroundJobs'
import { createRoutineService } from '../src/main/botRoutines'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'

const tempDirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()?.()
    } catch {
      // Ignore teardown errors.
    }
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix = 'opengit-bot-inbox-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const DEFAULT_VISION_MODEL: AgentModelInfo = {
  provider: 'test',
  id: 'vision-model',
  name: 'Vision Model',
  images: true,
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

interface ScriptedPromptCall {
  sessionId: string
  message: string
  images?: Array<{ type: 'image'; data: string; mimeType: string }>
}

function createScriptedBackend(options: {
  models?: AgentModelInfo[]
  onPrompt?: (input: {
    sessionId: string
    message: string
    images?: Array<{ type: 'image'; data: string; mimeType: string }>
    emit: (event: AgentChatSessionEvent) => void
    setStreaming: (streaming: boolean) => void
  }) => Promise<void> | void
  onSteer?: (input: {
    sessionId: string
    message: string
    images?: Array<{ type: 'image'; data: string; mimeType: string }>
    emit: (event: AgentChatSessionEvent) => void
  }) => Promise<void> | void
  onCompact?: (instructions?: string) => Promise<{ summary: string; tokensBefore: number }>
  getContextStats?: () => { estimatedTokens: number; alreadyCompacted: boolean; hasHistory: boolean }
} = {}) {
  let availableModels: AgentModelInfo[] = options.models !== undefined ? [...options.models] : [DEFAULT_VISION_MODEL]
  const prompts: ScriptedPromptCall[] = []
  const steers: ScriptedPromptCall[] = []
  const completeCalls: Array<{ prompt: string; hasImage: boolean }> = []
  const emittersBySession = new Map<string, (event: AgentChatSessionEvent) => void>()

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [...availableModels]
    },
    async listChatModels() {
      return [...availableModels]
    },
    async resolveModel(ref) {
      if (ref) {
        const found = availableModels.find((m) => m.provider === ref.provider && m.id === ref.id)
        if (found) return found
      }
      return availableModels[0] ?? null
    },
    async complete(req) {
      completeCalls.push({ prompt: req.prompt, hasImage: Boolean(req.images?.length) })
      return { text: 'A single red pixel image.', model: availableModels[0] ?? DEFAULT_VISION_MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: availableModels[0] ?? DEFAULT_VISION_MODEL }
    },
    async syncSettings() {
      // No-op.
    },
    shutdown() {
      // No-op.
    },
    async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let currentModel: AgentModelInfo | null =
        (sessionOpts.preferredModel
          ? availableModels.find((m) => m.provider === sessionOpts.preferredModel!.provider && m.id === sessionOpts.preferredModel!.id)
          : undefined) ??
        availableModels[0] ??
        null
      let streaming = false
      const sessionId = sessionOpts.sessionId ?? 'session'
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of [...listeners]) listener(event)
      }
      emittersBySession.set(sessionId, emit)

      return {
        get model() {
          return currentModel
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
        async prepareAttachments(attachments) {
          const images: Array<{ type: 'image'; data: string; mimeType: string }> = []
          for (const att of attachments) {
            if ('path' in att && /\.(png|jpg|jpeg|webp)$/i.test(att.path)) {
              const buf = await fs.readFile(att.path)
              images.push({ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' })
            }
          }
          return { images, text: '', shown: [] }
        },
        async prepareImageForModel(filePath) {
          const buf = await fs.readFile(filePath)
          return { data: buf.toString('base64'), mimeType: 'image/png' }
        },
        async setModel(provider, id) {
          currentModel = availableModels.find((m) => m.provider === provider && m.id === id) ?? null
          if (!currentModel) throw new Error(`Model ${provider}/${id} unavailable`)
          return currentModel
        },
        async syncModel(preferred) {
          currentModel =
            (preferred
              ? availableModels.find((m) => m.provider === preferred.provider && m.id === preferred.id)
              : undefined) ??
            availableModels[0] ??
            null
        },
        getContextStats: options.getContextStats,
        compact: options.onCompact
          ? async (instructions) => options.onCompact!(instructions)
          : async () => ({ summary: 'Compacted', tokensBefore: 100 }),
        async prompt(message, images) {
          prompts.push({ sessionId, message, ...(images?.length ? { images: [...images] } : {}) })
          streaming = true
          try {
            if (options.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                images,
                emit,
                setStreaming: (next) => {
                  streaming = next
                },
              })
            } else {
              emit({ type: 'text', delta: `Reply: ${message.slice(0, 80)}` })
              emit({ type: 'message_end' })
              streaming = false
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            streaming = false
          }
        },
        async steer(message, images) {
          steers.push({ sessionId, message, ...(images?.length ? { images: [...images] } : {}) })
          if (options.onSteer) {
            await options.onSteer({ sessionId, message, images, emit })
          }
        },
        clearQueue() {
          // No-op.
        },
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        dispose() {
          streaming = false
          listeners.clear()
        },
      }
    },
  }

  return {
    backend,
    prompts,
    steers,
    completeCalls,
    emittersBySession,
    setAvailableModels(next: AgentModelInfo[]) {
      availableModels = [...next]
    },
  }
}

describe('durable per-bot inbox queue (issue #143)', () => {
  it('enqueues durably in bot.inbox without persisting base64 or inline file contents, rebuilds at dispatch, and survives graceful shutdown + startup auto-drain in FIFO order', async () => {
    const dir = await makeTempDir()
    const holdFirst = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Turn 1')) {
          await holdFirst.promise
        }
        emit({ type: 'text', delta: `OK:${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const bot = await bots1.api.create({ name: 'Inbox Bot', about: 'Durable inbox test' })

    // Create sample text file and image file to attach to queued prompt.
    const sampleTxtPath = path.join(dir, 'secret-doc.txt')
    const sampleTxtBody = 'UNIQUE_INLINE_BODY_SHOULD_NOT_BE_IN_QUEUE_PAYLOAD'
    await fs.writeFile(sampleTxtPath, sampleTxtBody, 'utf8')
    const sampleImgPath = path.join(dir, 'pixel.png')
    await fs.writeFile(sampleImgPath, Buffer.from(TINY_PNG_BASE64, 'base64'))

    // Start Turn 1 (blocks on holdFirst).
    await bots1.api.prompt(bot.id, 'Turn 1')
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))

    // Queue Turn 2 (with quote + text & image attachments) and Turn 3 while Turn 1 is active.
    await bots1.api.prompt(bot.id, 'Turn 2 with attachments', {
      quote: { messageId: '1', author: 'user', excerpt: 'Turn 1' },
      attachments: [{ path: sampleTxtPath }, { path: sampleImgPath }],
    })
    await bots1.api.prompt(bot.id, 'Turn 3')

    // Inspect raw queue_messages table in opengit.sqlite BEFORE shutdown:
    // Turn 1 must already be acked (ack-on-dispatch); Turn 2 and Turn 3 must be queued.
    const rawMessages = queues1.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
      partitionKey: botInboxPartitionKey(bot.id),
      limit: 20,
    })
    const queuedRows = rawMessages.filter((m) => m.state === 'queued')
    const ackedRows = rawMessages.filter((m) => m.state === 'acked')
    expect(ackedRows).toHaveLength(1)
    expect(queuedRows).toHaveLength(2)
    expect(queuedRows.map((m) => m.payload.text)).toEqual(['Turn 2 with attachments', 'Turn 3'])

    // Payload safety: NEVER persist base64 images or duplicated inline document content.
    const rawSqlDb = openSqliteConnection(path.join(dir, 'opengit.sqlite'))
    try {
      const payloadRows = rawSqlDb
        .prepare("SELECT payload FROM queue_messages WHERE queue = 'bot.inbox'")
        .all() as Array<{ payload: string }>
      for (const row of payloadRows) {
        expect(row.payload).not.toContain(TINY_PNG_BASE64)
        expect(row.payload).not.toContain('data:image/')
        expect(row.payload).not.toContain(sampleTxtBody)
        expect(row.payload).not.toContain('<attachments-manifest>')
        expect(row.payload).not.toContain('<file name=')
      }
    } finally {
      rawSqlDb.close()
    }

    // Bots list & detail reflect durable queued count = 2.
    const listBeforeRestart = await bots1.api.list()
    expect(listBeforeRestart.bots.find((b) => b.id === bot.id)?.queuedCount).toBe(2)

    // Graceful shutdown while Turn 1 is still active: Turn 2 & Turn 3 MUST survive; Turn 1 MUST NOT replay!
    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()
    holdFirst.resolve()

    // Count attachments before restart so we verify zero duplicate copies on re-dispatch.
    const dbCheck = openBotsDb(path.join(dir, 'bots.sqlite'))
    const attachmentCountBefore = dbCheck.listAttachments(bot.id).length
    dbCheck.close()
    expect(attachmentCountBefore).toBe(2)

    // Launch 2: fresh services against the same dataDir — startup auto-drain must dispatch Turn 2 then Turn 3 in FIFO order!
    const fake2 = createScriptedBackend()
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })

    // Before queues2.start(), non-live bot detail & list already hydrate durable queued items!
    const detailBeforeStart = await bots2.api.open(bot.id)
    expect(detailBeforeStart.bot.queuedCount).toBe(2)
    expect(detailBeforeStart.transcript.queued?.map((q) => q.text)).toEqual([
      'Turn 2 with attachments',
      'Turn 3',
    ])
    expect(detailBeforeStart.transcript.queued?.[0].attachments).toHaveLength(2)

    queues2.start()

    // Wait for auto-drain of Turn 2 and Turn 3 (and verify Turn 1 was NEVER replayed!).
    await vi.waitFor(() => expect(fake2.prompts).toHaveLength(2), { timeout: 5_000 })
    expect(fake2.prompts.some((p) => p.message.includes('Turn 1') && !p.message.includes('Turn 2'))).toBe(false)
    expect(fake2.prompts[0].message).toContain('Turn 2 with attachments')
    expect(fake2.prompts[0].message).toContain('<attachments-manifest>')
    expect(fake2.prompts[0].message).toContain(sampleTxtBody)
    expect(fake2.prompts[0].message).toContain('Turn 1') // quote context preserved!
    expect(fake2.prompts[0].images).toHaveLength(1)
    expect(fake2.prompts[0].images![0].data).toBe(TINY_PNG_BASE64)
    expect(fake2.prompts[1].message).toBe('[Message from the user:]\n\nTurn 3')

    // Post-turn image description was scheduled after Turn 2 settled, and no duplicate attachment rows were created!
    await vi.waitFor(() => expect(fake2.completeCalls.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 })
    const finalAttachments = await bots2.api.listAttachments(bot.id)
    expect(finalAttachments.attachments).toHaveLength(attachmentCountBefore)
    for (const att of finalAttachments.attachments) {
      expect(att.messageId).not.toBeNull()
    }
    expect((await bots2.api.list()).bots.find((b) => b.id === bot.id)?.queuedCount).toBe(0)
  })

  it('prevents duplicate execution on crash redelivery after user message persistence (idempotent redelivery)', async () => {
    const dir = await makeTempDir()
    const fake1 = createScriptedBackend()
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const bot = await bots1.api.create({ name: 'Idempotent Bot', about: '' })
    await bots1.api.prompt(bot.id, 'Exactly once prompt')
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))

    // Grab the acked inbox message ID and simulate a crash BEFORE ack by reverting its row in opengit.sqlite to `claimed`.
    const acked = queues1.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
      state: 'acked',
      partitionKey: botInboxPartitionKey(bot.id),
    })
    expect(acked).toHaveLength(1)
    const msgId = acked[0].id

    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()

    const rawSql = openSqliteConnection(path.join(dir, 'opengit.sqlite'))
    try {
      rawSql
        .prepare("UPDATE queue_messages SET state = 'claimed', attempts = 1, acked_at = NULL, claimed_by = 'crashed:1' WHERE id = ?")
        .run(msgId)
    } finally {
      rawSql.close()
    }

    // Launch 2: recovers the claimed row and redelivers it; bots service detects `inboxMessageId` in `bot_messages` and acks without replaying!
    const fake2 = createScriptedBackend()
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })
    queues2.start()

    await vi.waitFor(() => {
      const msg = queues2.getCore()?.getMessage(msgId)
      expect(msg?.state).toBe('acked')
    })
    expect(fake2.prompts).toHaveLength(0)
  })

  it('keeps items queued with visible blockedReason when bot has no model on startup, then auto-drains when a model is configured', async () => {
    const dir = await makeTempDir()
    const hold = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Busy')) await hold.promise
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const bot = await bots1.api.create({ name: 'NoModel Bot', about: '' })
    await bots1.api.prompt(bot.id, 'Busy')
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))
    await bots1.api.prompt(bot.id, 'Waiting for model')

    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()
    hold.resolve()

    // Launch 2 with NO configured models: item must stay queued (not dropped/dead-lettered) and surface blockedReason!
    const fake2 = createScriptedBackend({ models: [] })
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })
    queues2.start()

    await vi.waitFor(async () => {
      const detail = await bots2.api.open(bot.id)
      expect(detail.transcript.queued).toHaveLength(1)
      expect(detail.transcript.queued![0].blockedReason).toMatch(/no ai model/i)
    })
    const statsBlocked = queues2.stats(BOT_INBOX_QUEUE_NAME)
    expect(statsBlocked.queued).toBe(1)
    expect(statsBlocked.dead).toBe(0)
    const listBlocked = await bots2.api.list()
    const summaryBlocked = listBlocked.bots.find((b) => b.id === bot.id)!
    expect(summaryBlocked.queuedCount).toBe(1)
    expect(summaryBlocked.queueBlockedReason).toMatch(/no ai model/i)
    expect(fake2.prompts).toHaveLength(0)

    // Configure a model via syncSettings -> automatically unblocks and drains!
    fake2.setAvailableModels([DEFAULT_VISION_MODEL])
    await bots2.syncSettings({
      ...DEFAULT_SETTINGS.ai,
      defaultModel: { provider: DEFAULT_VISION_MODEL.provider, id: DEFAULT_VISION_MODEL.id },
    })

    await vi.waitFor(() =>
      expect(fake2.prompts.map((p) => p.message)).toEqual(['[Message from the user:]\n\nWaiting for model']),
    )
    await vi.waitFor(async () => {
      expect((await bots2.api.open(bot.id)).transcript.queued).toBeUndefined()
      expect((await bots2.api.list()).bots.find((b) => b.id === bot.id)?.queuedCount).toBe(0)
    })
  })

  it('auto-drains sub-bots on startup and reports durable queuedCount on sub-bot status', async () => {
    const dir = await makeTempDir()
    const holdChild = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Child busy')) await holdChild.promise
        emit({ type: 'text', delta: 'child done' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const parent = await bots1.api.create({ name: 'Parent', about: '' })
    const child = await bots1.api.create({ name: 'Child', about: '', parentBotId: parent.id })

    await bots1.api.prompt(child.id, 'Child busy')
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))
    await bots1.api.prompt(child.id, 'Child queued 1')
    await bots1.api.prompt(child.id, 'Child queued 2')

    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()
    holdChild.resolve()

    // Launch 2: before queues2.start(), sub-bot is NOT live, yet status.queuedCount is 2!
    const fake2 = createScriptedBackend()
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const toolCatalog = new BotToolRegistry()
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      toolCatalog,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })

    const statusEntry = toolCatalog.get('bot_status')
    if (!statusEntry || statusEntry.kind !== 'custom') throw new Error('Expected custom bot_status tool')
    const res = await statusEntry.tool.handler(
      { botId: parent.id, botName: parent.name, homeDir: parent.homeDir, profileIdentity: { profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' }, emit: () => undefined },
      { botId: child.id },
    )
    expect(res.isError).toBeFalsy()
    expect((res.details as { status: { queuedCount: number } }).status.queuedCount).toBe(2)

    // Starting queues2 auto-drains the sub-bot headlessly!
    queues2.start()
    await vi.waitFor(() =>
      expect(fake2.prompts.filter((p) => p.sessionId === child.id).map((p) => p.message)).toEqual([
        '[Message from the user:]\n\nChild queued 1',
        '[Message from the user:]\n\nChild queued 2',
      ]),
    )
  })

  it('preserves pending steer durably across crash/shutdown before steer_delivered and resumes on next launch', async () => {
    const dir = await makeTempDir()
    const hold = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Active turn')) await hold.promise
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      // Steer succeeds at backend call but never fires steer_delivered before shutdown.
      onSteer: async () => undefined,
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const bot = await bots1.api.create({ name: 'Steer Restart Bot', about: '' })
    await bots1.api.prompt(bot.id, 'Active turn')
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))
    await bots1.api.prompt(bot.id, 'Steered prompt')
    const steerId = (await bots1.api.open(bot.id)).transcript.queued![0].id

    await bots1.api.steerQueued(bot.id, steerId)
    expect(fake1.steers).toHaveLength(1)
    expect(queues1.getCore()?.getMessage(steerId)?.state).toBe('claimed')

    // Graceful shutdown before steer_delivered: claim must be released back to queued (NOT lost!).
    bots1.shutdown()
    queues1.shutdown()
    sharedDb1.close()
    hold.resolve()

    const fake2 = createScriptedBackend()
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })

    // Before start, it is durably queued and NOT stuck in steering state.
    const beforeStart = await bots2.api.open(bot.id)
    expect(beforeStart.transcript.queued).toHaveLength(1)
    expect(beforeStart.transcript.queued![0].text).toBe('Steered prompt')
    expect(beforeStart.transcript.queued![0].steering).toBeUndefined()

    queues2.start()
    await vi.waitFor(() =>
      expect(fake2.prompts.map((p) => p.message)).toEqual(['[Message from the user:]\n\nSteered prompt']),
    )
  })

  it('persists coalesced background job wakes durably across restart without losing any completions', async () => {
    const dir = await makeTempDir()
    const hold = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Main work')) await hold.promise
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const bot = await bots1.api.create({ name: 'Bg Coalesce Bot', about: '' })
    await bots1.api.prompt(bot.id, 'Main work')
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))

    const makeWake = (jobId: string, cmd: string): BotBackgroundWakeItem => ({
      botId: bot.id,
      botName: bot.name,
      jobId,
      command: cmd,
      cwd: bot.homeDir,
      state: 'done',
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 120,
      outputBytes: 12,
      truncated: false,
      outputPreview: `out-${jobId}`,
      outputPath: null,
      error: null,
      cancelReason: null,
      finishedAt: 1_700_000_000_000,
    })

    const w1 = await bots1.deliverBackgroundJobWake(bot.id, [makeWake('job-1', 'echo one')])
    const w2 = await bots1.deliverBackgroundJobWake(bot.id, [makeWake('job-2', 'echo two')])
    expect(w1.status).toBe('queued')
    expect(w2.status).toBe('coalesced')

    // Only ONE durable inbox row exists, holding BOTH job completions!
    const queued = queues1.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
      state: 'queued',
      partitionKey: botInboxPartitionKey(bot.id),
    })
    expect(queued).toHaveLength(1)
    expect(queued[0].payload.backgroundJobCompletions?.map((c) => c.jobId)).toEqual(['job-1', 'job-2'])

    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()
    hold.resolve()

    // Restart: single coalesced wake turn drains with BOTH job-1 and job-2 intact!
    const fake2 = createScriptedBackend()
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })
    queues2.start()

    await vi.waitFor(() => expect(fake2.prompts).toHaveLength(1))
    expect(fake2.prompts[0].message).toContain('job-1')
    expect(fake2.prompts[0].message).toContain('job-2')
  })

  it('preserves queued scheduled & manual routine triggers across restart (not marked interrupted), enforces durable one-queued-occurrence-per-routine, and keeps active-turn interrupted semantics', async () => {
    const dir = await makeTempDir()
    const nowMs = 1_700_000_000_000
    const hold = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Busy turn')) await hold.promise
        if (message.includes('Active Routine')) await hold.promise
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, now: () => nowMs, recordDeadLetterErrors: false })
    const jobs1 = createJobsService({ sharedDb: sharedDb1, now: () => nowMs })
    let routines1Ref: ReturnType<typeof createRoutineService> | null = null
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      now: () => nowMs,
      getRoutineService: () => routines1Ref,
      emitEvent: () => undefined,
    })
    const routines1 = createRoutineService({
      getDb: () => bots1.getDb(),
      jobs: jobs1,
      bots: {
        deliverRoutineTrigger: (input) => bots1.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (bId, rId) => bots1.hasQueuedRoutinePrompt(bId, rId),
        hasPendingRoutineRun: (runId) => bots1.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (bId, rId) => bots1.cancelQueuedRoutinePrompts(bId, rId),
        getBotName: (bId) => bots1.getBotContext(bId)?.botName ?? null,
      },
      getTimezone: () => 'UTC',
      now: () => nowMs,
    })
    routines1Ref = routines1
    queues1.start()
    jobs1.start()

    const botA = await bots1.api.create({ name: 'Routine Queued Bot', about: '' })
    const botB = await bots1.api.create({ name: 'Routine Active Bot', about: '' })

    const futureIso = new Date(nowMs + 3_600_000).toISOString()
    const { routine: manualRoutine } = routines1.createRoutine(botA.id, {
      name: 'Manual Queued Routine',
      instructions: 'Check queued manual work',
      schedule: { kind: 'once', at: futureIso },
    })
    const { routine: activeRoutine } = routines1.createRoutine(botB.id, {
      name: 'Active Routine',
      instructions: 'Long active routine',
      schedule: { kind: 'cron', expression: '0 9 * * *' },
    })

    // Occupy botA with a busy turn, then trigger manualRoutine so its trigger is QUEUED in bot.inbox.
    await bots1.api.prompt(botA.id, 'Busy turn')
    await vi.waitFor(() => expect(fake1.prompts.some((p) => p.sessionId === botA.id)).toBe(true))
    const { run: queuedManualRun } = await routines1.runRoutineNow(botA.id, manualRoutine.id)

    // Durable one-queued-occurrence-per-routine check is true for manualRoutine on botA.
    expect(bots1.hasQueuedRoutinePrompt(botA.id, manualRoutine.id)).toBe(true)

    // On botB (idle), trigger activeRoutine so it IS actively dispatched (acked in bot.inbox, running mid-turn).
    // Create a scheduled-like run directly via deliverRoutineTrigger by using a near-future cron or runRoutineNow:
    // Use an overdue one-off routine on botB so it is non-manual and will be marked interrupted + retried on restart!
    const { routine: activeOneOff } = routines1.createRoutine(botB.id, {
      name: 'Active One-Off',
      instructions: 'Active Routine mid-turn',
      schedule: { kind: 'once', at: new Date(nowMs + 500).toISOString() },
    })
    // Directly invoke deliver via botRoutines handler by creating a running run & dispatching:
    const db1 = bots1.getDb()!
    const activeRun = db1.createRoutineRun({
      id: 'run-active-mid-turn',
      routineId: activeOneOff.id,
      scheduledFor: nowMs + 500,
      attempt: 1,
      maxAttempts: 3,
      status: 'running',
      triggerKind: 'scheduled',
      retryable: null,
      summary: null,
      error: null,
      startedAt: nowMs,
      finishedAt: null,
    })
    const activeDelivery = await bots1.deliverRoutineTrigger({
      botId: botB.id,
      routineId: activeOneOff.id,
      runId: activeRun.id,
      text: 'Active Routine mid-turn',
      origin: {
        kind: 'system',
        source: 'routine',
        label: 'Routine: Active One-Off',
        routineId: activeOneOff.id,
        routineName: activeOneOff.name,
        runId: activeRun.id,
        attempt: 1,
        maxAttempts: 3,
        scheduledFor: nowMs + 500,
        triggerKind: 'scheduled',
      },
    })
    expect(activeDelivery.status).toBe('dispatched')
    expect(activeRoutine.id).toBeTruthy()

    // Shut down everything cleanly (simulating app restart).
    jobs1.shutdown()
    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()
    hold.resolve()

    // Launch 2: queues.start() BEFORE routines.reconcileOnStartup()!
    let routines2Ref: ReturnType<typeof createRoutineService> | null = null
    const fake2 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes(queuedManualRun.id)) {
          routines2Ref?.completeRoutine(botA.id, {
            routineId: manualRoutine.id,
            runId: queuedManualRun.id,
            outcome: 'success',
            summary: 'Completed after restart',
          })
        }
        emit({ type: 'text', delta: 'Finished routine' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, now: () => nowMs + 1000, recordDeadLetterErrors: false })
    const jobs2 = createJobsService({ sharedDb: sharedDb2, now: () => nowMs + 1000 })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      now: () => nowMs + 1000,
      getRoutineService: () => routines2Ref,
      emitEvent: () => undefined,
    })
    const routines2 = createRoutineService({
      getDb: () => bots2.getDb(),
      jobs: jobs2,
      bots: {
        deliverRoutineTrigger: (input) => bots2.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (bId, rId) => bots2.hasQueuedRoutinePrompt(bId, rId),
        hasPendingRoutineRun: (runId) => bots2.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (bId, rId) => bots2.cancelQueuedRoutinePrompts(bId, rId),
        getBotName: (bId) => bots2.getBotContext(bId)?.botName ?? null,
      },
      getTimezone: () => 'UTC',
      now: () => nowMs + 1000,
    })
    routines2Ref = routines2
    cleanups.push(() => {
      jobs2.shutdown()
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })

    // Even BEFORE starting, hasQueuedRoutinePrompt on non-live botA is true from durable inbox!
    expect(bots2.hasQueuedRoutinePrompt(botA.id, manualRoutine.id)).toBe(true)

    queues2.start()
    routines2.reconcileOnStartup()
    jobs2.start()

    // Active mid-turn run on botB WAS marked interrupted & scheduled for retry.
    const reconciledActive = bots2.getDb()!.getRoutineRun(activeRun.id)!
    expect(reconciledActive.status).toBe('failed')
    expect(reconciledActive.error).toBe('interrupted')

    // Queued manual run on botA was NOT marked interrupted — it drained on startup and succeeded via complete_routine!
    await vi.waitFor(() => {
      const updated = bots2.getDb()!.getRoutineRun(queuedManualRun.id)
      expect(updated?.status).toBe('succeeded')
      expect(updated?.summary).toBe('Completed after restart')
    })
    expect(fake2.prompts.some((p) => p.sessionId === botA.id && p.message.includes('Check queued manual work'))).toBe(true)
  })

  it('refreshes queued routine trigger and retry prompt/origin at dispatch time with execution-time Current time and strictly future Next scheduled run', async () => {
    const dir = await makeTempDir()
    let currentNow = Date.UTC(2026, 11, 26, 10, 0, 0) // 26 Dec 2026, 10:00 UTC
    let currentTz = 'UTC'
    const holdTurn1 = deferred<void>()
    const turn1Started = deferred<void>()
    const holdTurn2 = deferred<void>()
    const turn2Started = deferred<void>()
    let routineSvcRef: ReturnType<typeof createRoutineService> | null = null

    const fake = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Hold busy #1')) {
          turn1Started.resolve()
          await holdTurn1.promise
          emit({ type: 'text', delta: 'Busy #1 done' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('Hold busy #2')) {
          turn2Started.resolve()
          await holdTurn2.promise
          emit({ type: 'text', delta: 'Busy #2 done' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        // First routine attempt fails explicitly so attempt 2 retry is scheduled with previousError + previousSummary
        if (message.includes('attempt 1 of 3')) {
          const runMatch = /Run:\s+(\S+)/.exec(message)
          const rtnMatch = /\(id:\s+([^)]+)\)/.exec(message)
          if (runMatch && rtnMatch) {
            routineSvcRef?.completeRoutine(bot.id, {
              routineId: rtnMatch[1]!,
              runId: runMatch[1]!,
              outcome: 'failed',
              error: 'Upstream 503 timeout',
              summary: 'Checked 2 of 4 repos',
            })
          }
          emit({ type: 'text', delta: 'Attempt 1 failed' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('attempt 2 of 3')) {
          const runMatch = /Run:\s+(\S+)/.exec(message)
          const rtnMatch = /\(id:\s+([^)]+)\)/.exec(message)
          if (runMatch && rtnMatch) {
            routineSvcRef?.completeRoutine(bot.id, {
              routineId: rtnMatch[1]!,
              runId: runMatch[1]!,
              outcome: 'success',
              summary: 'Recovered on attempt 2',
            })
          }
          emit({ type: 'text', delta: 'Attempt 2 succeeded' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb.open()
    const queues = createQueuesService({ sharedDb, now: () => currentNow, recordDeadLetterErrors: false })
    const jobs = createJobsService({ sharedDb, now: () => currentNow, manual: true })
    const bots = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      queues,
      now: () => currentNow,
      getRoutineService: () => routineSvcRef,
      emitEvent: () => undefined,
    })
    const routines = createRoutineService({
      getDb: () => bots.getDb(),
      jobs,
      bots: {
        deliverRoutineTrigger: (input) => bots.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (bId, rId) => bots.hasQueuedRoutinePrompt(bId, rId),
        hasPendingRoutineRun: (runId) => bots.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (bId, rId) => bots.cancelQueuedRoutinePrompts(bId, rId),
        getBotName: (bId) => bots.getBotContext(bId)?.botName ?? null,
      },
      getTimezone: () => currentTz,
      now: () => currentNow,
    })
    routineSvcRef = routines
    queues.start()
    jobs.start()
    cleanups.push(() => {
      jobs.shutdown()
      queues.shutdown()
      bots.shutdown()
      sharedDb.close()
    })

    const bot = await bots.api.create({ name: 'Refresh Bot', about: 'Hourly worker' })
    const { routine } = routines.createRoutine(bot.id, {
      name: 'Hourly sync',
      instructions: 'Sync repository mirrors.',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    })

    // 1. Make bot busy at 10:55, then advance to 11:00 and fire routine -> queued with stale 11:00 Current time & 12:00 Next!
    currentNow = Date.UTC(2026, 11, 26, 10, 55, 0)
    await bots.api.prompt(bot.id, 'Hold busy #1')
    await turn1Started.promise

    currentNow = Date.UTC(2026, 11, 26, 11, 0, 0)
    jobs.pump()
    await jobs.waitForIdle()
    expect(bots.hasQueuedRoutinePrompt(bot.id, routine.id)).toBe(true)

    // 2. While queued, time advances past 12:00 to 12:15 (and timezone stays UTC)!
    //    Release turn 1 -> queued routine drains via post-settle path and MUST refresh Current time to 12:15 and Next to 13:00!
    currentNow = Date.UTC(2026, 11, 26, 12, 15, 0)
    holdTurn1.resolve()

    await vi.waitFor(() => {
      expect(fake.prompts.some((p) => p.message.includes('attempt 1 of 3'))).toBe(true)
    })
    const attempt1Prompt = fake.prompts.find((p) => p.message.includes('attempt 1 of 3'))!.message
    expect(attempt1Prompt).toContain('Current time: 26 Dec 2026, 12:15 (UTC)')
    expect(attempt1Prompt).toContain('Cron: 0 * * * *')
    expect(attempt1Prompt).toContain('Scheduled for: 26 Dec 2026, 11:00 (UTC)')
    expect(attempt1Prompt).toContain('Next scheduled run: 26 Dec 2026, 13:00 (UTC) (provisional)')

    // Persisted transcript message & origin match the refreshed model prompt identically!
    await vi.waitFor(() => {
      const r = routines.getRoutine(bot.id, routine.id)
      expect(r?.status).toBe('retrying')
      expect(r?.pendingRetryAttempt).toBe(2)
    })
    const detail1 = await bots.api.open(bot.id)
    const persistedAttempt1 = detail1.transcript.items.find(
      (i) => i.kind === 'user' && i.origin?.kind === 'system' && i.origin.source === 'routine' && i.origin.attempt === 1,
    )
    expect(persistedAttempt1?.kind).toBe('user')
    if (persistedAttempt1?.kind === 'user') {
      expect(attempt1Prompt.endsWith(persistedAttempt1.text)).toBe(true)
      expect(persistedAttempt1.text).toContain('Current time: 26 Dec 2026, 12:15 (UTC)')
      expect(persistedAttempt1.text).toContain('Next scheduled run: 26 Dec 2026, 13:00 (UTC) (provisional)')
      expect(persistedAttempt1.origin).toMatchObject({
        kind: 'system',
        source: 'routine',
        triggeredAt: Date.UTC(2026, 11, 26, 12, 15, 0),
        nextScheduledFor: Date.UTC(2026, 11, 26, 13, 0, 0),
        cronExpression: '0 * * * *',
      })
    }

    // 3. Make bot busy again before retry attempt 2 fires at 12:16 -> retry queues in bot.inbox with previousError & previousSummary
    await bots.api.prompt(bot.id, 'Hold busy #2')
    await turn2Started.promise

    currentNow = Date.UTC(2026, 11, 26, 12, 16, 0)
    jobs.pump()
    await jobs.waitForIdle()
    expect(bots.hasQueuedRoutinePrompt(bot.id, routine.id)).toBe(true)

    // 4. Advance clock past 13:00 to 13:05 and switch timezone to Europe/London before releasing turn 2!
    currentNow = Date.UTC(2026, 11, 26, 13, 5, 0)
    currentTz = 'Europe/London'
    holdTurn2.resolve()

    await vi.waitFor(() => {
      expect(fake.prompts.some((p) => p.message.includes('attempt 2 of 3'))).toBe(true)
    })
    const attempt2Prompt = fake.prompts.find((p) => p.message.includes('attempt 2 of 3'))!.message
    expect(attempt2Prompt).toContain('Current time: 26 Dec 2026, 13:05 (Europe/London)')
    expect(attempt2Prompt).toContain('Cron: 0 * * * *')
    expect(attempt2Prompt).toContain('Next scheduled run: 26 Dec 2026, 14:00 (Europe/London) (provisional)')
    expect(attempt2Prompt).toContain('Upstream 503 timeout')
    expect(attempt2Prompt).toContain('Checked 2 of 4 repos')

    await vi.waitFor(() => {
      const r = routines.getRoutine(bot.id, routine.id)
      expect(r?.lastRunStatus).toBe('succeeded')
    })
    const detail2 = await bots.api.open(bot.id)
    const persistedAttempt2 = detail2.transcript.items.find(
      (i) => i.kind === 'user' && i.origin?.kind === 'system' && i.origin.source === 'routine' && i.origin.attempt === 2,
    )
    expect(persistedAttempt2?.kind).toBe('user')
    if (persistedAttempt2?.kind === 'user') {
      expect(attempt2Prompt.endsWith(persistedAttempt2.text)).toBe(true)
      expect(persistedAttempt2.text).toContain('Current time: 26 Dec 2026, 13:05 (Europe/London)')
      expect(persistedAttempt2.text).toContain('Next scheduled run: 26 Dec 2026, 14:00 (Europe/London) (provisional)')
      expect(persistedAttempt2.text).toContain('Upstream 503 timeout')
      expect(persistedAttempt2.text).toContain('Checked 2 of 4 repos')
      expect(persistedAttempt2.origin).toMatchObject({
        kind: 'system',
        source: 'routine',
        attempt: 2,
        triggeredAt: Date.UTC(2026, 11, 26, 13, 5, 0),
        nextScheduledFor: Date.UTC(2026, 11, 26, 14, 0, 0),
        cronExpression: '0 * * * *',
        timezone: 'Europe/London',
      })
    }
  })

  it('cancels queued non-manual routine prompts on conversion to manual while preserving queued manual Run now prompts, and skips stale non-manual triggers at dispatch time', async () => {
    const dir = await makeTempDir()
    let currentNow = Date.UTC(2026, 11, 26, 10, 0, 0)
    const holdBusy1 = deferred<void>()
    const busy1Started = deferred<void>()
    const holdBusy2 = deferred<void>()
    const busy2Started = deferred<void>()
    let routineSvcRef: ReturnType<typeof createRoutineService> | null = null

    const fake = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Hold busy conversion #1')) {
          busy1Started.resolve()
          await holdBusy1.promise
          emit({ type: 'text', delta: 'Busy #1 done' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (message.includes('Hold busy guard #2')) {
          busy2Started.resolve()
          await holdBusy2.promise
          emit({ type: 'text', delta: 'Busy #2 done' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        const runMatch = /Run:\s+(\S+)/.exec(message)
        const rtnMatch = /\(id:\s+([^)]+)\)/.exec(message)
        if (runMatch && rtnMatch) {
          routineSvcRef?.completeRoutine(bot.id, {
            routineId: rtnMatch[1]!,
            runId: runMatch[1]!,
            outcome: 'success',
            summary: 'Manual run completed',
          })
        }
        emit({ type: 'text', delta: 'Done' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb.open()
    const queues = createQueuesService({ sharedDb, now: () => currentNow, recordDeadLetterErrors: false })
    const jobs = createJobsService({ sharedDb, now: () => currentNow, manual: true })
    const bots = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      queues,
      now: () => currentNow,
      getRoutineService: () => routineSvcRef,
      emitEvent: () => undefined,
    })
    const routines = createRoutineService({
      getDb: () => bots.getDb(),
      jobs,
      bots: {
        deliverRoutineTrigger: (input) => bots.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (bId, rId) => bots.hasQueuedRoutinePrompt(bId, rId),
        hasPendingRoutineRun: (runId) => bots.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (bId, rId, opts) => bots.cancelQueuedRoutinePrompts(bId, rId, opts),
        getBotName: (bId) => bots.getBotContext(bId)?.botName ?? null,
      },
      getTimezone: () => 'UTC',
      now: () => currentNow,
    })
    routineSvcRef = routines
    queues.start()
    jobs.start()
    cleanups.push(() => {
      jobs.shutdown()
      queues.shutdown()
      bots.shutdown()
      sharedDb.close()
    })

    const bot = await bots.api.create({ name: 'Conversion Bot', about: 'Tests manual conversion guards' })
    const { routine: r1 } = routines.createRoutine(bot.id, {
      name: 'Hourly audit',
      instructions: 'Audit logs.',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    })

    // 1. Hold bot busy, queue BOTH a scheduled fire AND a manual Run now for r1
    await bots.api.prompt(bot.id, 'Hold busy conversion #1')
    await busy1Started.promise

    currentNow = Date.UTC(2026, 11, 26, 11, 0, 0)
    jobs.pump()
    await jobs.waitForIdle()
    const { run: manualRun } = await routines.runRoutineNow(bot.id, r1.id, 'user')

    const scheduledRun = routines.listRoutineRuns(bot.id, r1.id, 10).find((r) => r.triggerKind === 'scheduled')!
    expect(scheduledRun).toBeDefined()
    expect(scheduledRun.status).toBe('running')
    expect(manualRun.status).toBe('running')

    // 2. Convert r1 -> manual while bot is still busy:
    //    scheduled queued prompt is cancelled + run finalized as cancelled; manual Run now prompt stays queued!
    routines.updateRoutine(bot.id, r1.id, { schedule: { kind: 'manual' } }, 'user')

    const afterConvertSched = bots.getDb()!.getRoutineRun(scheduledRun.id)
    expect(afterConvertSched?.status).toBe('cancelled')
    expect(afterConvertSched?.retryable).toBe(false)
    expect(bots.getDb()!.getRoutineRun(manualRun.id)?.status).toBe('running')

    // Release busy #1 -> ONLY the manual Run now executes (scheduled prompt never reaches the model)
    holdBusy1.resolve()
    await vi.waitFor(() => {
      expect(bots.getDb()!.getRoutineRun(manualRun.id)?.status).toBe('succeeded')
    })
    expect(fake.prompts.some((p) => p.message.includes(scheduledRun.id))).toBe(false)
    expect(fake.prompts.some((p) => p.message.includes(manualRun.id))).toBe(true)

    // 3. Defense-in-depth dispatch-time guard:
    //    Queue a scheduled trigger on r2, then directly mutate DB to scheduleKind='manual' + incremented scheduleRevision
    //    (simulating a race where cancelQueuedRoutinePrompts didn't catch the item before dispatch).
    const { routine: r2 } = routines.createRoutine(bot.id, {
      name: 'Guarded routine',
      instructions: 'Should not fire after manual conversion.',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    })

    await bots.api.prompt(bot.id, 'Hold busy guard #2')
    await busy2Started.promise

    currentNow = Date.UTC(2026, 11, 26, 12, 0, 0)
    jobs.pump()
    await jobs.waitForIdle()
    const staleSchedRun = routines.listRoutineRuns(bot.id, r2.id, 10).find((r) => r.triggerKind === 'scheduled')!
    expect(staleSchedRun.status).toBe('running')

    // Directly flip r2 to manual in SQLite (bypassing cancelQueuedRoutinePrompts) so the queued item reaches dispatch!
    bots.getDb()!.updateRoutine(r2.id, {
      scheduleKind: 'manual',
      cronExpression: null,
      runAt: null,
      nextRunAt: null,
      enabled: true,
      scheduleRevision: r2.scheduleRevision + 1,
      updatedAt: currentNow,
    })

    holdBusy2.resolve()
    await vi.waitFor(() => {
      expect(bots.getDb()!.getRoutineRun(staleSchedRun.id)?.status).toBe('cancelled')
    })
    expect(bots.getDb()!.getRoutineRun(staleSchedRun.id)?.retryable).toBe(false)
    expect(fake.prompts.some((p) => p.message.includes(staleSchedRun.id))).toBe(false)
  })

  it('blocks manual compaction and proactive idle compaction while durable inbox items are pending, drains inbox after compaction finishes, and purges inbox + unlinked attachments on bot deletion', async () => {
    const dir = await makeTempDir()
    const compactCalls: string[] = []
    const hold = deferred<void>()
    const holdCompact = deferred<void>()
    const compactStarted = deferred<void>()
    const fake1 = createScriptedBackend({
      getContextStats: () => ({ estimatedTokens: 150_000, alreadyCompacted: false, hasHistory: true }),
      onCompact: async () => {
        compactCalls.push('compact')
        compactStarted.resolve()
        await holdCompact.promise
        return { summary: 'ok', tokensBefore: 150_000 }
      },
      onPrompt: async ({ message, emit }) => {
        if (message === '[Message from the user:]\n\nHold') await hold.promise
        emit({ type: 'text', delta: `reply:${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        proactiveIdleCompact: true,
        resumeCompactIdleMs: 25,
        resumeCompactMinTokens: 100_000,
      },
      emitEvent: () => undefined,
    })
    queues1.start()

    const bot1 = await bots1.api.create({ name: 'Compact Gated', about: '' })
    const bot2 = await bots1.api.create({ name: 'Delete Purge', about: '' })
    const bot3 = await bots1.api.create({ name: 'Post Compact Drain', about: '' })
    const attPath = path.join(dir, 'temp-note.txt')
    await fs.writeFile(attPath, 'cleanup me', 'utf8')

    // Complete one turn on bot3 so it has history, then start manual compaction and queue a durable prompt behind it.
    await bots1.api.prompt(bot3.id, 'Seed history')
    await vi.waitFor(() => expect(fake1.prompts.filter((p) => p.sessionId === bot3.id)).toHaveLength(1))

    // Start manual compaction on bot3; while compacting, enqueue a durable prompt and verify it drains after compaction finishes.
    const compactPromise = bots1.api.compact(bot3.id)
    await compactStarted.promise
    expect(compactCalls).toHaveLength(1)
    await bots1.api.prompt(bot3.id, 'After compaction')
    expect(
      queues1.peek(BOT_INBOX_QUEUE_NAME, { state: 'queued', partitionKey: botInboxPartitionKey(bot3.id) }),
    ).toHaveLength(1)
    expect(fake1.prompts.filter((p) => p.sessionId === bot3.id)).toHaveLength(1)

    holdCompact.resolve()
    await compactPromise

    // Durable prompt queued during compaction drains automatically once compaction finishes.
    await vi.waitFor(() => {
      expect(fake1.prompts.filter((p) => p.sessionId === bot3.id).map((p) => p.message)).toEqual([
        '[Message from the user:]\n\nSeed history',
        '[Message from the user:]\n\nAfter compaction',
      ])
    })
    expect(
      queues1.peek(BOT_INBOX_QUEUE_NAME, { state: ['queued', 'claimed'], partitionKey: botInboxPartitionKey(bot3.id) }),
    ).toHaveLength(0)

    // Now test proactive idle compaction gating when a durable inbox item is pending on bot1 & bot2.
    await bots1.api.prompt(bot1.id, 'Hold')
    await bots1.api.prompt(bot2.id, 'Hold')
    await vi.waitFor(() =>
      expect(fake1.prompts.filter((p) => p.message === '[Message from the user:]\n\nHold')).toHaveLength(2),
    )
    await bots1.api.prompt(bot1.id, 'Queued on bot1')
    await bots1.api.prompt(bot2.id, 'Queued on bot2', { attachments: [{ path: attPath }] })

    // Wait well past resumeCompactIdleMs (25ms); proactive idle compaction must NOT fire while durable items are pending.
    const compactCountBeforeWait = compactCalls.length
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(compactCalls.length).toBe(compactCountBeforeWait)

    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()
    hold.resolve()

    // Launch 2 with NO models and aggressive proactive idle compaction:
    // bot1 has a pending durable inbox item (blocked on missing model) and is idle -> proactive idle compaction must NOT fire!
    const compactCalls2: string[] = []
    const fake2 = createScriptedBackend({
      models: [],
      getContextStats: () => ({ estimatedTokens: 150_000, alreadyCompacted: false, hasHistory: true }),
      onCompact: async () => {
        compactCalls2.push('compact')
        return { summary: 'ok', tokensBefore: 150_000 }
      },
    })
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        proactiveIdleCompact: true,
        resumeCompactIdleMs: 15,
        resumeCompactMinTokens: 100_000,
      },
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })

    // Manual compact on non-live bot1 must be rejected because durable inbox has a pending item!
    await expect(bots2.api.compact(bot1.id)).rejects.toThrow(/finish its current task before compacting/i)

    // Open bot1 (live idle session with durable queued item) and wait past resumeCompactIdleMs -> still zero proactive compactions.
    await bots2.api.open(bot1.id)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(compactCalls2).toHaveLength(0)

    // Deleting bot2 purges ALL of bot2's durable inbox items, leaving bot1's queued item untouched.
    await bots2.api.delete(bot2.id)
    expect(
      queues2.peek(BOT_INBOX_QUEUE_NAME, { partitionKey: botInboxPartitionKey(bot2.id) }),
    ).toHaveLength(0)
    expect(
      queues2.peek(BOT_INBOX_QUEUE_NAME, { state: 'queued', partitionKey: botInboxPartitionKey(bot1.id) }),
    ).toHaveLength(1)
  })

  it('fails safely with clear errors and cleans up attachments when opengit.sqlite is degraded', async () => {
    const dir = await makeTempDir()
    // Corrupt opengit.sqlite so SharedOpengitDb enters degraded mode.
    await fs.writeFile(path.join(dir, 'opengit.sqlite'), 'not a valid sqlite db')
    const degradedDb = createSharedOpengitDb({
      filePath: () => path.join(dir, 'opengit.sqlite'),
      onAlert: () => undefined,
    })
    degradedDb.open()
    expect(degradedDb.getDegraded()).not.toBeNull()

    const queues = createQueuesService({ sharedDb: degradedDb, recordDeadLetterErrors: false })
    queues.start()

    const fake = createScriptedBackend()
    const bots = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      queues,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues.shutdown()
      bots.shutdown()
      degradedDb.close()
    })

    const bot = await bots.api.create({ name: 'Degraded Inbox Bot', about: '' })
    const notePath = path.join(dir, 'orphan-check.txt')
    await fs.writeFile(notePath, 'hello', 'utf8')

    // Reads degrade safely.
    const list = await bots.api.list()
    expect(list.bots.find((b) => b.id === bot.id)?.queuedCount).toBe(0)
    const detail = await bots.api.open(bot.id)
    expect(detail.transcript.queued).toBeUndefined()
    expect(bots.hasQueuedRoutinePrompt(bot.id, 'rtn-1')).toBe(false)

    // Writes fail cleanly with degraded-mode error and leave zero orphaned attachments!
    await expect(
      bots.api.prompt(bot.id, 'Should fail', { attachments: [{ path: notePath }] }),
    ).rejects.toThrow(/degraded mode|unavailable/i)
    expect((await bots.api.listAttachments(bot.id)).attachments).toHaveLength(0)
    expect(fake.prompts).toHaveLength(0)
  })

  it('formats queued origin labels and sanitizes queued items & blocked reasons for Remote Web', () => {
    expect(formatQueuedOriginLabel(undefined)).toBe('You')
    expect(formatQueuedOriginLabel({ kind: 'user' })).toBe('You')
    expect(formatQueuedOriginLabel({ kind: 'bot', botId: 'bot-1', botName: 'Reviewer' })).toBe('Reviewer')
    expect(
      formatQueuedOriginLabel({ kind: 'system', source: 'routine', routineName: 'Morning Digest' }),
    ).toBe('Routine · Morning Digest')
    expect(
      formatQueuedOriginLabel({ kind: 'system', source: 'background-job', label: 'Background jobs' }),
    ).toBe('Background jobs')
    expect(formatQueuedOriginLabel({ kind: 'system', label: 'Sub-bot Worker' })).toBe('Sub-bot Worker')

    const origin: MessageOrigin = {
      kind: 'system',
      source: 'routine',
      label: 'Routine /Users/alice/secret',
      routineName: 'Sync /Users/alice/repo',
    }
    const sanitizedTranscript = sanitizeTranscriptForWeb(
      {
        items: [],
        busy: false,
        queued: [
          {
            id: 'q-1',
            text: 'Run check',
            origin,
            createdAt: 1_700_000_000_000,
            blockedReason: 'Failed reading /Users/alice/config.json',
            lastError: 'ENOENT /Users/alice/file.txt',
            attachments: [
              {
                name: 'report.txt',
                path: '/Users/alice/bot/attachments/report.txt',
                attachmentId: 'att-1',
                attachmentKind: 'text',
                sizeBytes: 42,
              },
            ],
          },
        ],
      },
      'bot-1',
    )
    const q = sanitizedTranscript.queued![0]
    expect(q.blockedReason).not.toContain('/Users/alice')
    expect(q.lastError).not.toContain('/Users/alice')
    expect((q.origin as Extract<MessageOrigin, { kind: 'system' }>).routineName).not.toContain('/Users/alice')
    expect(q.attachments![0].path).toBeUndefined()

    const sanitizedEvent = sanitizeChatEventForWeb(
      {
        type: 'queued',
        id: 'q-2',
        text: 'Check',
        origin,
        blockedReason: 'Missing /Users/alice/model',
      } as AgentChatEvent,
      'bot-1',
    )
    expect(sanitizedEvent.type === 'queued' && sanitizedEvent.blockedReason).not.toContain('/Users/alice')

    const sanitizedSummary = sanitizeBotSummaryForWeb({
      id: 'bot-1',
      name: 'Alpha',
      parentBotId: null,
      groupId: null,
      about: '',
      createdAt: 1,
      updatedAt: 1,
      model: null,
      resolvedModel: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      mcpServers: [],
      homeDir: '/Users/alice/bots/bot-1',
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
      queuedCount: 3,
      queueBlockedReason: 'Blocked at /Users/alice/db',
    })
    expect(sanitizedSummary.queuedCount).toBe(3)
    expect(sanitizedSummary.queueBlockedReason).not.toContain('/Users/alice')
  })

  it('preserves bot.command worktree cancellation alongside durable bot.inbox', async () => {
    const dir = await makeTempDir()
    const worktreeDir = path.join(dir, 'wt-feature')
    await fs.mkdir(worktreeDir, { recursive: true })
    const cmdHold = deferred<void>()
    let cancelledSignal = false

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb.open()
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    const jobs = createJobsService({ sharedDb })
    const events = createEventBus({ sharedDb })
    const fake = createScriptedBackend()
    const bots = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      queues,
      eventBus: events,
      emitEvent: () => undefined,
    })
    const bgJobs = createBotBackgroundJobsService({
      jobs,
      queues,
      getBotContext: (botId) => bots.getBotContext(botId),
      deliverWake: (botId, items) => bots.deliverBackgroundJobWake(botId, items),
      coalesceWindowMs: 0,
      executor: async (input) => {
        input.signal.addEventListener('abort', () => {
          cancelledSignal = true
          cmdHold.resolve()
        })
        await cmdHold.promise
        throw new Error('aborted')
      },
    })
    const catalog = new BotToolRegistry()
    bgJobs.registerTools(catalog)
    bgJobs.register()
    queues.start()
    jobs.start()
    cleanups.push(() => {
      bgJobs.shutdown()
      jobs.shutdown()
      queues.shutdown()
      bots.shutdown()
      events.dispose()
      sharedDb.close()
    })

    const bot = await bots.api.create({ name: 'Worktree Bot', about: '' })
    const runEntry = catalog.get('run_in_background')
    if (!runEntry || runEntry.kind !== 'custom') throw new Error('Expected custom run_in_background tool')
    const started = await runEntry.tool.handler(
      { botId: bot.id, botName: bot.name, homeDir: bot.homeDir, profileIdentity: { profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' }, emit: () => undefined },
      { command: 'sleep 60', cwd: worktreeDir },
    )
    expect(started.isError).toBeFalsy()
    await vi.waitFor(() => expect(jobs.list({ states: ['running'] })).toHaveLength(1))

    const cancelledCount = bgJobs.cancelJobsForWorktree(worktreeDir)
    expect(cancelledCount).toBe(1)
    await vi.waitFor(() => expect(cancelledSignal).toBe(true))
    // Wake arrives via bot.background.wake -> durable bot.inbox -> bot wakes with removal reason!
    await vi.waitFor(() => expect(fake.prompts.some((p) => p.message.includes('Worktree removed'))).toBe(true))
    expect(queues.stats(BOT_BACKGROUND_WAKE_QUEUE).dead).toBe(0)
  })

  it('persists queued message_bot prompts with attachments across restart without duplicate attachment copies', async () => {
    const dir = await makeTempDir()
    const holdTarget = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Target busy')) await holdTarget.promise
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const catalog1 = new BotToolRegistry()
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      toolCatalog: catalog1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const sender = await bots1.api.create({ name: 'Sender Bot', about: '' })
    const target = await bots1.api.create({ name: 'Target Bot', about: '' })
    const sharedDoc = path.join(sender.homeDir, 'handoff.txt')
    await fs.writeFile(sharedDoc, 'HANDOFF_SECRET_BODY_REBUILT_AT_DISPATCH', 'utf8')

    await bots1.api.prompt(target.id, 'Target busy')
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))

    const msgTool = catalog1.get('message_bot')
    if (!msgTool || msgTool.kind !== 'custom') throw new Error('Expected custom message_bot tool')
    const sendRes = await msgTool.tool.handler(
      {
        botId: sender.id,
        botName: sender.name,
        homeDir: sender.homeDir,
        profileIdentity: { profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' },
        emit: () => undefined,
      },
      {
        botId: target.id,
        text: 'Please review handoff after restart',
        attachments: [{ path: sharedDoc, store: true }],
      },
    )
    expect(sendRes.isError).toBeFalsy()

    // Verify no inline text body was persisted in opengit.sqlite.
    const rawSql = openSqliteConnection(path.join(dir, 'opengit.sqlite'))
    try {
      const rows = rawSql
        .prepare("SELECT payload FROM queue_messages WHERE queue = 'bot.inbox' AND state = 'queued'")
        .all() as Array<{ payload: string }>
      expect(rows).toHaveLength(1)
      expect(rows[0].payload).not.toContain('HANDOFF_SECRET_BODY_REBUILT_AT_DISPATCH')
    } finally {
      rawSql.close()
    }

    const attCountBefore = (await bots1.api.listAttachments(target.id)).attachments.length
    expect(attCountBefore).toBe(1)

    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()
    holdTarget.resolve()

    // Restart: message_bot prompt auto-drains with rebuilt inline content and origin attribution, zero duplicate attachments!
    const fake2 = createScriptedBackend()
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })
    queues2.start()

    await vi.waitFor(() => expect(fake2.prompts).toHaveLength(1))
    expect(fake2.prompts[0].sessionId).toBe(target.id)
    expect(fake2.prompts[0].message).toContain('Please review handoff after restart')
    expect(fake2.prompts[0].message).toContain('HANDOFF_SECRET_BODY_REBUILT_AT_DISPATCH')
    expect(fake2.prompts[0].message).toContain('Sender Bot')
    expect((await bots2.api.listAttachments(target.id)).attachments).toHaveLength(attCountBefore)
  })

  it('allows removeQueued on a non-live blocked bot, cleans newly created unlinked attachments without deleting deduped ones, and cancels queued routine runs', async () => {
    const dir = await makeTempDir()
    const hold = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Busy')) await hold.promise
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const jobs1 = createJobsService({ sharedDb: sharedDb1 })
    let routines1Ref: ReturnType<typeof createRoutineService> | null = null
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      getRoutineService: () => routines1Ref,
      emitEvent: () => undefined,
    })
    const routines1 = createRoutineService({
      getDb: () => bots1.getDb(),
      jobs: jobs1,
      bots: {
        deliverRoutineTrigger: (input) => bots1.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (bId, rId) => bots1.hasQueuedRoutinePrompt(bId, rId),
        hasPendingRoutineRun: (runId) => bots1.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (bId, rId) => bots1.cancelQueuedRoutinePrompts(bId, rId),
        getBotName: (bId) => bots1.getBotContext(bId)?.botName ?? null,
      },
      getTimezone: () => 'UTC',
    })
    routines1Ref = routines1
    queues1.start()
    jobs1.start()

    const bot = await bots1.api.create({ name: 'NonLive Remove Bot', about: '' })
    const preexistingFile = path.join(dir, 'preexisting.txt')
    const newOnlyFile = path.join(dir, 'new-only.txt')
    await fs.writeFile(preexistingFile, 'already linked file content', 'utf8')
    await fs.writeFile(newOnlyFile, 'newly attached file content', 'utf8')

    // Turn 1 links preexistingFile.
    await bots1.api.prompt(bot.id, 'Busy', { attachments: [{ path: preexistingFile }] })
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))

    // Queue a user prompt referencing BOTH preexistingFile (deduped) and newOnlyFile (newly created).
    await bots1.api.prompt(bot.id, 'Remove me', {
      attachments: [{ path: preexistingFile }, { path: newOnlyFile }],
    })
    // Also queue a manual routine trigger.
    const { routine } = routines1.createRoutine(bot.id, {
      name: 'Cancellable Routine',
      instructions: 'Do check',
      schedule: { kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString() },
    })
    const { run: queuedRun } = await routines1.runRoutineNow(bot.id, routine.id)

    jobs1.shutdown()
    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()
    hold.resolve()

    // Launch 2 with NO models -> bot stays non-live & blocked!
    const fake2 = createScriptedBackend({ models: [] })
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const jobs2 = createJobsService({ sharedDb: sharedDb2 })
    let routines2Ref: ReturnType<typeof createRoutineService> | null = null
    const events2: Array<{ botId: string; event: AgentChatEvent }> = []
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      getRoutineService: () => routines2Ref,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') events2.push(payload as AppEvents['bots:event'])
      },
    })
    const routines2 = createRoutineService({
      getDb: () => bots2.getDb(),
      jobs: jobs2,
      bots: {
        deliverRoutineTrigger: (input) => bots2.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (bId, rId) => bots2.hasQueuedRoutinePrompt(bId, rId),
        hasPendingRoutineRun: (runId) => bots2.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (bId, rId) => bots2.cancelQueuedRoutinePrompts(bId, rId),
        getBotName: (bId) => bots2.getBotContext(bId)?.botName ?? null,
      },
      getTimezone: () => 'UTC',
    })
    routines2Ref = routines2
    cleanups.push(() => {
      jobs2.shutdown()
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })
    queues2.start()
    routines2.reconcileOnStartup()
    jobs2.start()

    const detail = await bots2.api.open(bot.id)
    expect(detail.transcript.queued).toHaveLength(2)
    const userQueued = detail.transcript.queued!.find((q) => q.text === 'Remove me')!
    const routineQueued = detail.transcript.queued!.find((q) => q.origin?.kind === 'system' && q.origin.source === 'routine')!

    // Remove the queued user prompt while bot is NOT live.
    await bots2.api.removeQueued(bot.id, userQueued.id)
    expect(events2.some((e) => e.botId === bot.id && e.event.type === 'queued_removed' && e.event.id === userQueued.id)).toBe(true)

    // Newly created unlinked attachment is deleted; pre-existing deduped attachment remains intact!
    await vi.waitFor(async () => {
      const remainingAtts = (await bots2.api.listAttachments(bot.id)).attachments
      expect(remainingAtts.map((a) => a.originalName)).toEqual(['preexisting.txt'])
    })

    // Remove the queued routine item -> routine run is finalized as cancelled!
    await bots2.api.removeQueued(bot.id, routineQueued.id)
    expect(bots2.getDb()!.getRoutineRun(queuedRun.id)?.status).toBe('cancelled')
    expect((await bots2.api.open(bot.id)).transcript.queued).toBeUndefined()
    expect((await bots2.api.list()).bots.find((b) => b.id === bot.id)?.queuedCount).toBe(0)
  })

  it('drains remaining durable inbox prompts after an active turn rejects with a provider error', async () => {
    const dir = await makeTempDir()
    const holdFail = deferred<void>()
    const events: Array<{ botId: string; event: AgentChatEvent }> = []
    const fake = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Will fail')) {
          await holdFail.promise
          throw new Error('Synthetic provider outage')
        }
        emit({ type: 'text', delta: `ok:${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb.open()
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    const bots = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      queues,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') events.push(payload as AppEvents['bots:event'])
      },
    })
    cleanups.push(() => {
      queues.shutdown()
      bots.shutdown()
      sharedDb.close()
    })
    queues.start()

    const bot = await bots.api.create({ name: 'Error Drain Bot', about: '' })
    await bots.api.prompt(bot.id, 'Will fail')
    await vi.waitFor(() =>
      expect(fake.prompts.map((p) => p.message)).toEqual(['[Message from the user:]\n\nWill fail']),
    )

    await bots.api.prompt(bot.id, 'Follow-up one')
    await bots.api.prompt(bot.id, 'Follow-up two')
    expect(
      queues.peek(BOT_INBOX_QUEUE_NAME, { state: 'queued', partitionKey: botInboxPartitionKey(bot.id) }),
    ).toHaveLength(2)

    // Reject the active turn's prompt promise; queued follow-ups must NOT stall and must drain in FIFO order.
    holdFail.resolve()
    await vi.waitFor(() => {
      expect(fake.prompts.map((p) => p.message)).toEqual([
        '[Message from the user:]\n\nWill fail',
        '[Message from the user:]\n\nFollow-up one',
        '[Message from the user:]\n\nFollow-up two',
      ])
    })
    expect(
      events.some(
        (e) => e.botId === bot.id && e.event.type === 'notice' && e.event.tone === 'error' && e.event.text.includes('Synthetic provider outage'),
      ),
    ).toBe(true)
    await vi.waitFor(() => {
      expect(queues.peek(BOT_INBOX_QUEUE_NAME, { state: ['queued', 'claimed'], partitionKey: botInboxPartitionKey(bot.id) })).toHaveLength(0)
    })
  })

  it('emits queued event, broadcasts list, and drains when immediate dispatch releases back to queued due to concurrent compaction', async () => {
    const dir = await makeTempDir()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        emit({ type: 'text', delta: `reply:${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const bot = await bots1.api.create({ name: 'Race Bot', about: '' })
    await bots1.api.prompt(bot.id, 'Seed history')
    await vi.waitFor(() => expect(fake1.prompts).toHaveLength(1))
    // Ensure a session file exists on disk so `compact()` is allowed on a cold restart.
    const layoutSessionFile = path.join(bot.homeDir, BOT_CHAT_HISTORY_FILENAME)
    await fs.mkdir(path.dirname(layoutSessionFile), { recursive: true })
    await fs.writeFile(layoutSessionFile, '{"type":"session"}\n', 'utf8')

    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()

    // Launch 2: bot is NOT live yet. Hold `createChatSession` so `compact()` and a concurrent
    // immediate inbox dispatch (`deliverBackgroundJobWake`) race on the same `ensureLiveSession()` promise!
    const holdSession = deferred<void>()
    const sessionRequested = deferred<void>()
    const holdCompact = deferred<void>()
    const compactStarted = deferred<void>()
    const events: Array<{ botId: string; event: AgentChatEvent }> = []
    let latestQueuedCount = 0

    const fake2 = createScriptedBackend({
      onCompact: async () => {
        compactStarted.resolve()
        await holdCompact.promise
        return { summary: 'compacted', tokensBefore: 100_000 }
      },
      onPrompt: async ({ message, emit }) => {
        emit({ type: 'text', delta: `reply:${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const baseCreateSession = fake2.backend.createChatSession.bind(fake2.backend)
    fake2.backend.createChatSession = async (opts) => {
      sessionRequested.resolve()
      await holdSession.promise
      return baseCreateSession(opts)
    }

    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const bots2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dir,
      queues: queues2,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') events.push(payload as AppEvents['bots:event'])
        if (ev === 'bots:list') {
          const list = (payload as AppEvents['bots:list']).bots
          latestQueuedCount = list.find((b) => b.id === bot.id)?.queuedCount ?? 0
        }
      },
    })
    cleanups.push(() => {
      queues2.shutdown()
      bots2.shutdown()
      sharedDb2.close()
    })
    queues2.start()

    // 1. Start manual compaction while durable queue is empty -> pauses inside `ensureLiveSession()`.
    const compactPromise = bots2.api.compact(bot.id)
    await sessionRequested.promise

    // 2. Concurrently deliver a wake -> `canAttemptImmediate = true`, claims inbox item, awaits the SAME `ensureLiveSession()`.
    const wakePromise = bots2.deliverBackgroundJobWake(bot.id, [
      {
        botId: bot.id,
        botName: bot.name,
        jobId: 'job-race-1',
        command: 'echo raced',
        cwd: bot.homeDir,
        state: 'done',
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 12,
        outputBytes: 12,
        truncated: false,
        outputPreview: 'raced output',
        outputPath: null,
        error: null,
        cancelReason: null,
        finishedAt: 1_700_000_000_000,
      },
    ])

    // 3. Let `ensureLiveSession` resolve: `compact()` sets `live.compacting = true` first, so
    // `dispatchClaimedInboxMessage` sees `live.compacting === true`, releases the claim back to `queued`,
    // and returns `{ dispatched: false }` -> must fall through to emit `queued`, broadcast `queuedCount: 1`, and drain!
    await new Promise((resolve) => setTimeout(resolve, 10))
    holdSession.resolve()
    await compactStarted.promise

    const wakeRes = await wakePromise
    expect(wakeRes.status).toBe('queued')
    expect(
      queues2.peek(BOT_INBOX_QUEUE_NAME, { state: 'queued', partitionKey: botInboxPartitionKey(bot.id) }),
    ).toHaveLength(1)
    expect(
      events.some(
        (e) =>
          e.botId === bot.id &&
          e.event.type === 'queued' &&
          e.event.origin?.kind === 'system' &&
          e.event.origin.source === 'background-job',
      ),
    ).toBe(true)
    expect(latestQueuedCount).toBe(1)

    // 4. Finish compaction -> durable queued wake dispatches automatically!
    holdCompact.resolve()
    await compactPromise

    await vi.waitFor(() => {
      expect(fake2.prompts.some((p) => p.message.includes('echo raced'))).toBe(true)
    })
    await vi.waitFor(() => expect(latestQueuedCount).toBe(0))
  })

  it('preserves deduped unlinked attachments referenced by another queued inbox item and cleans up on non-live removeQueued before db initialization', async () => {
    const dir = await makeTempDir()
    const hold = deferred<void>()
    const fake1 = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message === '[Message from the user:]\n\nHold') await hold.promise
        emit({ type: 'text', delta: `reply:${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const bots1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const botA = await bots1.api.create({ name: 'Dedup A', about: '' })
    const botB = await bots1.api.create({ name: 'Dedup Remove Both', about: '' })

    const sharedFile = path.join(dir, 'shared-dedup.txt')
    await fs.writeFile(sharedFile, 'identical content for dedup', 'utf8')

    // Case (a): Prompt 1 creates the attachment (`newlyCreated: true`), Prompt 2 reuses it via SHA-256 dedup (`newlyCreated: false`).
    await bots1.api.prompt(botA.id, 'Hold')
    await vi.waitFor(() => expect(fake1.prompts.filter((p) => p.sessionId === botA.id)).toHaveLength(1))
    await bots1.api.prompt(botA.id, 'Prompt A1', { attachments: [{ path: sharedFile }] })
    await bots1.api.prompt(botA.id, 'Prompt A2', { attachments: [{ path: sharedFile }] })

    const queuedA = (await bots1.api.open(botA.id)).transcript.queued!
    expect(queuedA).toHaveLength(2)
    // Remove Prompt A1 — the shared unlinked attachment MUST survive because Prompt A2 still references it in `bot.inbox`!
    await bots1.api.removeQueued(botA.id, queuedA[0].id)
    const attsAfterFirstRemove = (await bots1.api.listAttachments(botA.id)).attachments
    expect(attsAfterFirstRemove).toHaveLength(1)
    expect(attsAfterFirstRemove[0].originalName).toBe('shared-dedup.txt')

    // Case (a2): On botB, queue two prompts with the same deduped attachment, remove BOTH -> ownership transfers and attachment is cleaned up!
    await bots1.api.prompt(botB.id, 'Hold')
    await vi.waitFor(() => expect(fake1.prompts.filter((p) => p.sessionId === botB.id)).toHaveLength(1))
    await bots1.api.prompt(botB.id, 'Prompt B1', { attachments: [{ path: sharedFile }] })
    await bots1.api.prompt(botB.id, 'Prompt B2', { attachments: [{ path: sharedFile }] })
    const queuedB = (await bots1.api.open(botB.id)).transcript.queued!
    await bots1.api.removeQueued(botB.id, queuedB[0].id)
    expect((await bots1.api.listAttachments(botB.id)).attachments).toHaveLength(1)
    await bots1.api.removeQueued(botB.id, queuedB[1].id)
    await vi.waitFor(async () => {
      expect((await bots1.api.listAttachments(botB.id)).attachments).toHaveLength(0)
    })

    // Release hold on botA so Prompt A2 dispatches cleanly with the preserved shared attachment!
    hold.resolve()
    await vi.waitFor(() => {
      expect(fake1.prompts.filter((p) => p.sessionId === botA.id).map((p) => p.message)).toEqual([
        '[Message from the user:]\n\nHold',
        expect.stringContaining('Prompt A2'),
      ])
    })
    const linkedAttA = (await bots1.api.listAttachments(botA.id)).attachments[0]
    expect(linkedAttA.messageId).not.toBeNull()

    queues1.shutdown()
    bots1.shutdown()
    sharedDb1.close()

    // Case (b): Fresh dir so `botsCold2` starts with completely uninitialized `db` (`db === null`).
    const holdC = deferred<void>()
    const fakeC = createScriptedBackend({
      onPrompt: async ({ message, emit }) => {
        if (message.includes('Hold C')) await holdC.promise
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const dirCold = await makeTempDir('opengit-bot-inbox-cold-')
    const coldFile2 = path.join(dirCold, 'cold-only.txt')
    await fs.writeFile(coldFile2, 'must be cleaned before db init', 'utf8')
    const sharedDbCold1 = createSharedOpengitDb({ filePath: () => path.join(dirCold, 'opengit.sqlite') })
    sharedDbCold1.open()
    const queuesCold1 = createQueuesService({ sharedDb: sharedDbCold1, recordDeadLetterErrors: false })
    const botsCold1 = createBotsApi({
      backend: fakeC.backend,
      dataDir: () => dirCold,
      queues: queuesCold1,
      emitEvent: () => undefined,
    })
    queuesCold1.start()
    const coldBot = await botsCold1.api.create({ name: 'Cold Init Bot', about: '' })
    await botsCold1.api.prompt(coldBot.id, 'Hold C')
    await vi.waitFor(() => expect(fakeC.prompts).toHaveLength(1))
    await botsCold1.api.prompt(coldBot.id, 'Remove before db init', { attachments: [{ path: coldFile2 }] })
    const coldQueued = queuesCold1.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
      state: 'queued',
      partitionKey: botInboxPartitionKey(coldBot.id),
    })[0]!
    queuesCold1.shutdown()
    botsCold1.shutdown()
    sharedDbCold1.close()
    holdC.resolve()

    // Launch 2 WITHOUT calling `list()`, `open()`, or `queues.start()` — `db` is still null inside `botsCold2`!
    const fakeCold2 = createScriptedBackend({ models: [] })
    const sharedDbCold2 = createSharedOpengitDb({ filePath: () => path.join(dirCold, 'opengit.sqlite') })
    sharedDbCold2.open()
    const queuesCold2 = createQueuesService({ sharedDb: sharedDbCold2, recordDeadLetterErrors: false })
    const botsCold2 = createBotsApi({
      backend: fakeCold2.backend,
      dataDir: () => dirCold,
      queues: queuesCold2,
      emitEvent: () => undefined,
    })
    cleanups.push(() => {
      queuesCold2.shutdown()
      botsCold2.shutdown()
      sharedDbCold2.close()
    })

    // First API call on fresh `botsCold2` is `removeQueued` directly (before `db` was lazily initialized).
    await botsCold2.api.removeQueued(coldBot.id, coldQueued.id)

    await vi.waitFor(async () => {
      expect((await botsCold2.api.listAttachments(coldBot.id)).attachments).toHaveLength(0)
    })
  })
})
