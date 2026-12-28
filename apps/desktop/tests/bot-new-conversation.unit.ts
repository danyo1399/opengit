/**
 * Unit & integration tests for Issue #178:
 * Unified destructive **New conversation** action for Pi-backed and CLI-backed bots.
 */
import { existsSync, mkdirSync, promises as fs, writeFileSync } from 'node:fs'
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
import { createRoutineService } from '../src/main/botRoutines'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { attachRendererBridge, createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { openSqliteConnection } from '../src/main/db/sqlite'
import type { AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_CHAT_HISTORY_FILENAME,
  BOT_INBOX_QUEUE_NAME,
  botInboxPartitionKey,
  buildNewConversationConfirmationCopy,
  type BotCompactionResult,
} from '../src/shared/bots'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'
import { createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'

const TEST_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: true,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function makeTempDir(prefix = 'opengit-new-conv-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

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

function createFakePiBackend(options?: {
  hasModel?: () => boolean
  onPrompt?: (ctx: {
    sessionId: string
    sessionFile: string
    message: string
    emit: (ev: AgentChatSessionEvent) => void
    executeTool: (name: string, args: Record<string, unknown>) => Promise<unknown>
  }) => Promise<void> | void
  onCompact?: (ctx: {
    sessionId: string
    emit: (ev: AgentChatSessionEvent) => void
  }) => Promise<BotCompactionResult>
}) {
  const createdSessions: Array<{ sessionId: string; sessionFile: string; hadFileOnCreate: boolean }> = []
  const disposedSessionIds: string[] = []
  const promptHistoryBySession = new Map<string, string[]>()
  const compactCalls: string[] = []
  const sessionTokens = new Map<string, number>()

  const hasModel = options?.hasModel ?? (() => true)

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return hasModel() ? [TEST_MODEL] : []
    },
    async listChatModels() {
      return hasModel() ? [TEST_MODEL] : []
    },
    async resolveModel() {
      return hasModel() ? TEST_MODEL : null
    },
    async runReadOnlyTask() {
      return { text: '', model: TEST_MODEL }
    },
    async syncSettings() {},
    shutdown() {},
    async complete() {
      return { text: 'Described image.', model: TEST_MODEL }
    },
    async createChatSession(createOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const sessionId = createOpts.sessionId ?? 'session'
      const sessionFile = createOpts.sessionFile ?? path.join(createOpts.cwd, BOT_CHAT_HISTORY_FILENAME)
      const hadFileOnCreate = existsSync(sessionFile)
      createdSessions.push({ sessionId, sessionFile, hadFileOnCreate })

      const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
      const emit = (ev: AgentChatSessionEvent) => {
        for (const fn of [...listeners]) fn(ev)
      }
      const toolsByName = new Map((createOpts.customTools ?? []).map((t) => [t.name, t]))
      let streaming = false
      let compacting = false
      let currentModel: AgentModelInfo | null = hasModel() ? TEST_MODEL : null
      const sessionTurnHistory: string[] = hadFileOnCreate ? [...(promptHistoryBySession.get(sessionId) ?? [])] : []
      if (!hadFileOnCreate) {
        promptHistoryBySession.set(sessionId, sessionTurnHistory)
        sessionTokens.set(sessionId, 0)
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return currentModel
        },
        get isStreaming() {
          return streaming
        },
        get isCompacting() {
          return compacting
        },
        get sessionFile() {
          return existsSync(sessionFile) ? sessionFile : undefined
        },
        getContextStats() {
          const tokens = sessionTokens.get(sessionId) ?? 0
          return {
            estimatedTokens: tokens,
            alreadyCompacted: false,
            hasHistory: sessionTurnHistory.length > 0,
          }
        },
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt(message: string) {
          streaming = true
          mkdirSync(path.dirname(sessionFile), { recursive: true })
          writeFileSync(sessionFile, `${JSON.stringify({ type: 'user', text: message })}\n`, { flag: 'a' })
          sessionTurnHistory.push(message)
          sessionTokens.set(sessionId, (sessionTokens.get(sessionId) ?? 0) + 120_000)
          try {
            if (options?.onPrompt) {
              await options.onPrompt({
                sessionId,
                sessionFile,
                message,
                emit,
                executeTool: async (name, args) => {
                  const tool = toolsByName.get(name)
                  if (!tool) throw new Error(`Tool not found: ${name}`)
                  return tool.execute(args, new AbortController().signal)
                },
              })
            } else {
              const reply = `Reply #${sessionTurnHistory.length} (priorTurns=${sessionTurnHistory.length - 1}): ${message.slice(0, 80)}`
              emit({ type: 'text', delta: reply })
              emit({ type: 'message_end' })
              streaming = false
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            streaming = false
          }
        },
        async compact(): Promise<BotCompactionResult> {
          compacting = true
          compactCalls.push(sessionId)
          emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…', transient: true })
          try {
            if (options?.onCompact) {
              return await options.onCompact({ sessionId, emit })
            }
            const result: BotCompactionResult = {
              summary: 'Compacted summary.',
              tokensBefore: sessionTokens.get(sessionId) ?? 0,
              estimatedTokensAfter: 5_000,
            }
            emit({ type: 'notice', tone: 'info', text: 'Compacted conversation.' })
            return result
          } finally {
            compacting = false
          }
        },
        async abort() {
          streaming = false
          compacting = false
          emit({ type: 'settled', aborted: true })
        },
        async setModel(provider: string, id: string) {
          currentModel = { ...TEST_MODEL, provider, id }
          return currentModel
        },
        async syncModel() {},
        async steer() {},
        dispose() {
          disposedSessionIds.push(sessionId)
          listeners.clear()
        },
      }
      return handle
    },
  }

  return { backend, createdSessions, disposedSessionIds, compactCalls, promptHistoryBySession }
}

describe('Bot New conversation (Issue #178)', () => {
  it('builds complete FR-1/FR-2 confirmation copy for Pi and CLI bots including queued prompt warning', () => {
    const piIdle = buildNewConversationConfirmationCopy({ name: 'Reviewer', backend: 'pi', queuedCount: 0 })
    expect(piIdle.title).toContain('Reviewer')
    expect(piIdle.lead).toMatch(/cannot be undone/i)
    expect(piIdle.deletedItems.join('\n')).toContain('chat-history.jsonl')
    expect(piIdle.deletedItems.join('\n')).toMatch(/pinned messages/i)
    expect(piIdle.deletedItems.join('\n')).toMatch(/message-owned attachments/i)
    expect(piIdle.deletedItems.join('\n')).toMatch(/queued inbox prompts/i)
    expect(piIdle.preservedSummary).toContain('AGENTS.md')
    expect(piIdle.preservedSummary).toMatch(/rules and skills/i)
    expect(piIdle.preservedSummary).toMatch(/unattached attachments/i)
    expect(piIdle.queuedWarning).toBeNull()
    expect(piIdle.confirmLabel).toBe('New conversation')

    const cliQueued = buildNewConversationConfirmationCopy({
      name: 'MediaBot',
      backend: 'cli-agent',
      cliHarnessId: 'antigravity',
      queuedCount: 2,
    })
    expect(cliQueued.deletedItems.join('\n')).toMatch(/Antigravity CLI conversation ID/i)
    expect(cliQueued.queuedWarning).toContain('2 pending queued prompts')
  })

  it('clears Pi chat history, FTS, pins, message-owned attachments/files, metadata, and session file while preserving knowledge, skill & unattached attachments, routines, channels, and analytics, then lazily starts a fresh session', async () => {
    const dir = await makeTempDir()
    const externalDir = await makeTempDir('opengit-new-conv-files-')
    const msgFile = path.join(externalDir, 'message-doc.txt')
    const unattachedFile = path.join(externalDir, 'keep-unattached.txt')
    const skillFile = path.join(externalDir, 'skill-guide.txt')
    await fs.writeFile(msgFile, 'message owned attachment content alpha')
    await fs.writeFile(unattachedFile, 'unattached reusable content beta')
    await fs.writeFile(skillFile, 'skill owned content gamma')

    const bus = createEventBus()
    const bridgedEvents: Array<{ event: string; payload: unknown }> = []
    const unsubBridge = attachRendererBridge(bus, (event, payload) => {
      bridgedEvents.push({ event, payload })
    })
    cleanups.push(() => unsubBridge())

    const fakePi = createFakePiBackend()
    const svc = createBotsApi({
      backend: fakePi.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      eventBus: bus,
      thumbnailGenerator: async () => ({
        bytes: Buffer.from('FAKE_THUMB_WEBP'),
        width: 100,
        height: 80,
        ext: '.webp',
        mimeType: 'image/webp',
      }),
    })
    cleanups.push(() => svc.shutdown())

    const group = await svc.api.createGroup('Engineering')
    const bot = await svc.api.create({
      name: 'Architect',
      about: 'System design partner.',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })
    await svc.api.setBotGroup(bot.id, group.id)
    await svc.api.setPinned(bot.id, true)
    await svc.api.update(bot.id, { settings: { showThinkingAndTools: true } })

    // 1. Send a message with a message-owned image attachment (generates file + thumbnail) and a doc attachment.
    await svc.api.prompt(bot.id, 'Remember secret phrase ORION-7741.', {
      attachments: [
        { path: msgFile },
        { name: 'diagram.png', mimeType: 'image/png', data: Buffer.from('PNG_BYTES_1').toString('base64') },
      ],
    })
    await vi.waitFor(async () => {
      const detail = await svc.api.open(bot.id)
      expect(detail.bot.busy).toBe(false)
      expect(detail.transcript.items.length).toBeGreaterThanOrEqual(2)
    })

    const db = svc.getDb()!
    const messagesBefore = db.listMessages(bot.id)
    expect(messagesBefore.length).toBeGreaterThanOrEqual(2)
    const assistantMsg = messagesBefore.find((m) => m.role === 'assistant')!

    // Pin the assistant message.
    await svc.api.setMessagePinned(bot.id, assistantMsg.id, true)
    expect((await svc.api.listPinnedMessages(bot.id))).toHaveLength(1)

    // Add a rule referencing the assistant message as sourceMessageId.
    db.addRule(bot.id, { content: 'Always prefer immutable value objects.', sourceMessageId: assistantMsg.id })

    // Add a skill with a skill-owned attachment, AND also link that skill-owned attachment to a chat message via bot_message_attachments!
    const skill = await svc.api.saveSkill(bot.id, {
      name: 'architecture-checklist',
      description: 'Checklist for reviews.',
      content: 'Check boundaries and failure modes.',
      addAttachments: [{ path: skillFile }],
    })
    const skillAttsBefore = db.listAttachmentsByKnowledge(bot.id, skill.id)
    expect(skillAttsBefore).toHaveLength(1)
    const skillAtt = skillAttsBefore[0]
    db.linkAttachmentsToMessage(bot.id, [skillAtt.id], assistantMsg.id)

    // Add an unattached bot-owned attachment (`message_id IS NULL AND knowledge_id IS NULL`).
    const unattachedPath = path.join(bot.homeDir, 'attachments', 'unattached-note.txt')
    await fs.mkdir(path.dirname(unattachedPath), { recursive: true })
    await fs.copyFile(unattachedFile, unattachedPath)
    const unattachedRecord = db.insertAttachment({
      id: 'att-unattached-keep',
      botId: bot.id,
      messageId: null,
      knowledgeId: null,
      storedName: 'unattached-note.txt',
      storedPath: unattachedPath,
      originalPath: unattachedFile,
      originalName: 'keep-unattached.txt',
      mimeType: 'text/plain',
      sizeBytes: 32,
      kind: 'text',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: 'unattached reusable content beta',
      imageDescription: '',
      contentHash: 'hash-unattached-keep',
      thumbnailPath: null,
      mediaDurationMs: null,
      mediaWidth: null,
      mediaHeight: null,
      createdAt: Date.now(),
    })

    // Record unread count & an AI exchange row (analytics/diagnostics) to verify preservation/reset.
    db.incrementUnread(bot.id, Date.now())
    db.insertAiExchange({
      id: 'exch-keep-1',
      botId: bot.id,
      botName: bot.name,
      sessionId: bot.id,
      source: 'chat',
      provider: 'openai',
      model: 'gpt-4o',
      api: 'openai-responses',
      reasoningLevel: null,
      status: 'ok',
      createdAt: Date.now(),
      completedAt: Date.now(),
      durationMs: 120,
      httpStatuses: [{ attempt: 1, status: 200, at: Date.now() }],
      canonicalContextJson: null,
      providerPayloadJson: null,
      responseJson: null,
      error: null,
      messageCount: 2,
      toolCount: 0,
      requestChars: 50,
      responseChars: 60,
      requestEstTokens: 15,
      responseEstTokens: 18,
    })

    // Capture message-owned attachment files & thumbnails on disk before clearing.
    const allAttsBefore = db.listAttachments(bot.id)
    const msgOwnedBefore = allAttsBefore.filter(
      (a) => a.knowledgeId === null && a.id !== unattachedRecord.id,
    )
    expect(msgOwnedBefore).toHaveLength(2)
    for (const att of msgOwnedBefore) {
      expect(existsSync(att.storedPath)).toBe(true)
    }
    const imgAttBefore = msgOwnedBefore.find((a) => a.kind === 'image')!
    expect(imgAttBefore.thumbnailPath).toBeTruthy()
    expect(existsSync(imgAttBefore.thumbnailPath!)).toBe(true)

    const chatHistoryPath = path.join(bot.homeDir, BOT_CHAT_HISTORY_FILENAME)
    const agentsMdPath = path.join(bot.homeDir, 'AGENTS.md')
    const agentsMdBefore = await fs.readFile(agentsMdPath, 'utf8')
    expect(existsSync(chatHistoryPath)).toBe(true)
    expect(db.getBot(bot.id)?.idleCompactionAnchorAt).not.toBeNull()

    bridgedEvents.length = 0

    // 2. Execute New conversation!
    const res = await svc.api.newConversation(bot.id)
    expect(res.botId).toBe(bot.id)
    expect(res.deletedMessages).toBe(messagesBefore.length)
    expect(res.deletedPins).toBe(1)
    expect(res.deletedAttachments).toBe(2)
    expect(res.purgedQueued).toBe(0)
    expect(res.previousPiSessionFile).toBe(BOT_CHAT_HISTORY_FILENAME)

    // 3. Verify Pi session disposed and chat-history.jsonl removed (lazy creation on next turn).
    expect(fakePi.disposedSessionIds).toContain(bot.id)
    expect(existsSync(chatHistoryPath)).toBe(false)

    // 4. Verify bot_messages, FTS, pins, and bot_message_attachments are completely cleared.
    expect(db.listMessages(bot.id)).toHaveLength(0)
    expect(db.searchMessages(bot.id, { query: 'ORION' })).toHaveLength(0)
    expect(db.listPinnedMessages(bot.id)).toHaveLength(0)
    const detailAfter = await svc.api.open(bot.id)
    expect(detailAfter.transcript.items).toHaveLength(0)
    expect(detailAfter.bot.lastMessage).toBeNull()
    expect(detailAfter.bot.lastMessageAt).toBeNull()
    expect(detailAfter.bot.unread).toBe(0)
    expect(detailAfter.bot.piSessionFile).toBeNull()
    expect(db.getBot(bot.id)?.idleCompactionAnchorAt).toBeNull()

    // 5. Verify message-owned attachment rows, FTS, stored files, and thumbnails are removed;
    //    skill-owned (even though it had a message link!) and unattached attachments are preserved!
    for (const att of msgOwnedBefore) {
      expect(existsSync(att.storedPath)).toBe(false)
      if (att.thumbnailPath) expect(existsSync(att.thumbnailPath)).toBe(false)
      expect(db.getAttachment(bot.id, att.id)).toBeNull()
    }
    const remainingAtts = db.listAttachments(bot.id)
    expect(remainingAtts.map((a) => a.id).sort()).toEqual([unattachedRecord.id, skillAtt.id].sort())
    const preservedSkillAtt = db.getAttachment(bot.id, skillAtt.id)!
    expect(preservedSkillAtt.knowledgeId).toBe(skill.id)
    expect(preservedSkillAtt.messageId).toBeNull()
    expect(preservedSkillAtt.messageIds ?? []).toEqual([])
    expect(db.listAttachmentMessageIds(bot.id, skillAtt.id)).toEqual([])
    expect(existsSync(preservedSkillAtt.storedPath)).toBe(true)
    expect(existsSync(unattachedRecord.storedPath)).toBe(true)
    expect(db.searchAttachments(bot.id, { query: 'alpha' })).toHaveLength(0)
    expect(db.searchAttachments(bot.id, { query: 'beta' })).toHaveLength(1)

    // FTS5 integrity checks across all virtual tables!
    const rawCheck = openSqliteConnection(path.join(dir, 'bots.sqlite'))
    try {
      expect(() => rawCheck.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('integrity-check');")).not.toThrow()
      expect(() => rawCheck.exec("INSERT INTO bot_attachments_fts(bot_attachments_fts) VALUES('integrity-check');")).not.toThrow()
      expect(() => rawCheck.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('integrity-check');")).not.toThrow()
    } finally {
      rawCheck.close()
    }

    // 6. Verify preserved bot config, AGENTS.md, rules/skills (with dangling sourceMessageId cleared), channels, and AI exchanges!
    const preservedBot = db.getBot(bot.id)!
    expect(preservedBot.name).toBe('Architect')
    expect(preservedBot.about).toBe('System design partner.')
    expect(preservedBot.groupId).toBe(group.id)
    expect(preservedBot.pinned).toBe(true)
    expect(preservedBot.settings.showThinkingAndTools).toBe(true)
    expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(agentsMdBefore)
    const knowledgeAfter = db.listKnowledge(bot.id)
    expect(knowledgeAfter).toHaveLength(2)
    expect(knowledgeAfter.find((k) => k.kind === 'rule')?.sourceMessageId).toBeNull()
    expect(knowledgeAfter.find((k) => k.kind === 'skill')?.name).toBe('architecture-checklist')
    expect(db.getAiExchange('exch-keep-1')).not.toBeNull()
    const channelAfter = await svc.api.getChannel(bot.id)
    expect(channelAfter.events.length).toBeGreaterThanOrEqual(1)

    // 7. Verify live Desktop/event-bus broadcasts!
    expect(bridgedEvents.some((e) => e.event === 'bots:conversation-cleared')).toBe(true)
    expect(bridgedEvents.some((e) => e.event === 'bots:attachments')).toBe(true)
    expect(bridgedEvents.some((e) => e.event === 'bots:pins')).toBe(true)
    expect(bridgedEvents.some((e) => e.event === 'bots:knowledge')).toBe(true)
    expect(bridgedEvents.some((e) => e.event === 'bots:list')).toBe(true)

    // 8. Next prompt lazily creates a brand-new Pi session file with zero prior turns and re-attaching old file works cleanly!
    expect(existsSync(chatHistoryPath)).toBe(false)
    await svc.api.prompt(bot.id, 'Fresh turn after new conversation.', {
      attachments: [{ path: msgFile }],
    })
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('priorTurns=0'))).toBe(true)
    })
    expect(existsSync(chatHistoryPath)).toBe(true)
    expect(fakePi.createdSessions).toHaveLength(2)
    expect(fakePi.createdSessions[1].hadFileOnCreate).toBe(false)
    expect(db.getBot(bot.id)?.piSessionFile).toBe(BOT_CHAT_HISTORY_FILENAME)
  })

  it('purges durable bot.inbox queued prompts, cleans queued newly-created attachments, and reconciles pending routine runs without leaving stale running runs', async () => {
    const dir = await makeTempDir()
    const externalDir = await makeTempDir('opengit-new-conv-inbox-')
    const queuedFile = path.join(externalDir, 'queued-upload.txt')
    await fs.writeFile(queuedFile, 'queued prompt upload')

    const holdTurn = deferred<void>()
    let modelAvailable = true
    const fakePi = createFakePiBackend({
      hasModel: () => modelAvailable,
      onPrompt: async ({ emit }) => {
        emit({ type: 'text', delta: 'Blocking turn…' })
        await holdTurn.promise
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    cleanups.push(() => queues.shutdown())
    const jobs = createJobsService({ sharedDb, manual: true })
    cleanups.push(() => jobs.shutdown())
    const bus = createEventBus()

    let routineSvc!: ReturnType<typeof createRoutineService>
    const svc1 = createBotsApi({
      backend: fakePi.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      queues,
      eventBus: bus,
      getRoutineService: () => routineSvc,
    })

    routineSvc = createRoutineService({
      getDb: () => svc1.getDb(),
      jobs,
      eventBus: bus,
      bots: {
        deliverRoutineTrigger: (input) => svc1.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (botId, routineId) => svc1.hasQueuedRoutinePrompt(botId, routineId),
        hasPendingRoutineRun: (runId) => svc1.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (botId, routineId) => svc1.cancelQueuedRoutinePrompts(botId, routineId),
        getBotName: (botId) => svc1.getBotContext(botId)?.botName ?? null,
        getActiveTurnLineage: (botId) => svc1.getActiveTurnLineage(botId),
      },
      getTimezone: () => 'UTC',
    })

    const bot = await svc1.api.create({
      name: 'QueuedBot',
      about: 'Tests inbox purge and routine reconciliation.',
    })

    // Start an active turn so subsequent prompts & routine runs queue durably in `bot.inbox`.
    const activeTurnPromise = svc1.api.prompt(bot.id, 'Active turn holding session busy')
    await vi.waitFor(async () => {
      const list = await svc1.api.list()
      expect(list.bots.find((b) => b.id === bot.id)?.busy).toBe(true)
    })

    // Queue a user prompt WITH a newly created attachment behind the active turn.
    await svc1.api.prompt(bot.id, 'Queued user prompt waiting behind busy turn', {
      attachments: [{ path: queuedFile }],
    })

    // Create a routine and trigger a manual run (also queues in bot.inbox behind the active turn).
    const createdRoutine = await svc1.api.createRoutine(bot.id, {
      name: 'Hourly check',
      instructions: 'Check health.',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    })
    const runNow = await svc1.api.runRoutineNow(bot.id, createdRoutine.id)
    expect(runNow.run.status).toBe('running')

    await vi.waitFor(() => {
      const queued = queues.peek(BOT_INBOX_QUEUE_NAME, {
        partitionKey: botInboxPartitionKey(bot.id),
        state: ['queued', 'claimed'],
      })
      expect(queued.length).toBe(2)
    })

    // Simulate graceful shutdown while queued items remain, then restart with no AI model configured
    // so the bot is idle (not busy) with both queued prompts + routine run still pending in `bot.inbox`.
    holdTurn.resolve()
    modelAvailable = false
    await svc1.shutdown()
    await jobs.shutdown()
    await activeTurnPromise.catch(() => undefined)

    const jobs2 = createJobsService({ sharedDb, manual: true })
    cleanups.push(() => jobs2.shutdown())
    let routineSvc2!: ReturnType<typeof createRoutineService>
    const fakePi2 = createFakePiBackend({ hasModel: () => modelAvailable })
    const svc2 = createBotsApi({
      backend: fakePi2.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      queues,
      eventBus: bus,
      getRoutineService: () => routineSvc2,
    })
    cleanups.push(() => svc2.shutdown())

    routineSvc2 = createRoutineService({
      getDb: () => svc2.getDb(),
      jobs: jobs2,
      eventBus: bus,
      bots: {
        deliverRoutineTrigger: (input) => svc2.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (botId, routineId) => svc2.hasQueuedRoutinePrompt(botId, routineId),
        hasPendingRoutineRun: (runId) => svc2.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (botId, routineId) => svc2.cancelQueuedRoutinePrompts(botId, routineId),
        getBotName: (botId) => svc2.getBotContext(botId)?.botName ?? null,
        getActiveTurnLineage: (botId) => svc2.getActiveTurnLineage(botId),
      },
      getTimezone: () => 'UTC',
    })
    routineSvc2.reconcileOnStartup()

    const db = svc2.getDb()!
    const queuedAtts = db.listAttachments(bot.id)
    expect(queuedAtts).toHaveLength(1)
    const queuedAttPath = queuedAtts[0].storedPath
    expect(existsSync(queuedAttPath)).toBe(true)

    // Run New conversation while idle with queued items!
    const res = await svc2.api.newConversation(bot.id)
    expect(res.purgedQueued).toBe(2)
    expect(res.deletedAttachments).toBe(1)

    // Durable inbox is completely empty, queued attachment row & file are deleted, and routine itself is preserved while its pending run is cancelled!
    expect(
      queues.peek(BOT_INBOX_QUEUE_NAME, {
        partitionKey: botInboxPartitionKey(bot.id),
        state: ['queued', 'claimed'],
      }),
    ).toHaveLength(0)
    expect(db.listAttachments(bot.id)).toHaveLength(0)
    expect(existsSync(queuedAttPath)).toBe(false)
    expect(db.getRoutine(createdRoutine.id)).not.toBeNull()
    const reconciledRun = db.getRoutineRun(runNow.run.id)
    expect(reconciledRun?.status).toBe('cancelled')
    expect(db.listRunningRoutineRuns()).toHaveLength(0)

    // Even once a model becomes available, nothing old fires into the cleared conversation!
    modelAvailable = true
    await svc2.syncSettings({ defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id }, providers: [], customEndpoints: [] } as never)
    await new Promise((r) => setTimeout(r, 80))
    expect(db.listMessages(bot.id)).toHaveLength(0)
    expect(fakePi2.createdSessions).toHaveLength(0)
  })

  it('resets idle-compaction anchor and clears compaction attempt guards so no compaction fires against an empty conversation', async () => {
    vi.useFakeTimers()
    const baseTime = Date.UTC(2026, 6, 1, 12, 0, 0)
    vi.setSystemTime(baseTime)

    const dir = await makeTempDir()
    const fakePi = createFakePiBackend()
    const svc = createBotsApi({
      backend: fakePi.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      now: () => Date.now(),
      emitEvent: () => undefined,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        proactiveIdleCompact: true,
        resumeCompactIdleMs: 60_000,
        resumeCompactMinTokens: 50_000,
      },
    })
    cleanups.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'AnchorBot',
      about: '',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })

    await svc.api.prompt(bot.id, 'Large turn exceeding token floor.')
    await vi.advanceTimersByTimeAsync(10)
    expect(svc.getDb()!.getBot(bot.id)?.idleCompactionAnchorAt).not.toBeNull()

    // Clear conversation before idle timer fires.
    await svc.api.newConversation(bot.id)
    expect(svc.getDb()!.getBot(bot.id)?.idleCompactionAnchorAt).toBeNull()

    // Advance well past the idle compaction threshold: zero compaction calls should run!
    await vi.advanceTimersByTimeAsync(180_000)
    expect(fakePi.compactCalls).toHaveLength(0)
  })

  it('enforces server-side busy, compacting, and degraded database guards without mutating state', async () => {
    const dir = await makeTempDir()
    const promptGate = deferred<void>()
    const compactGate = deferred<void>()

    const fakePi = createFakePiBackend({
      onPrompt: async ({ emit }) => {
        emit({ type: 'text', delta: 'Working…' })
        await promptGate.promise
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onCompact: async ({ emit }) => {
        await compactGate.promise
        const result: BotCompactionResult = { summary: 'Done compact.', tokensBefore: 1000, estimatedTokensAfter: 100 }
        emit({ type: 'notice', tone: 'info', text: 'Compacted conversation.' })
        return result
      },
    })

    const svc = createBotsApi({
      backend: fakePi.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      emitEvent: () => undefined,
    })
    cleanups.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'GuardedBot',
      about: '',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })

    // 1. Busy guard: reject while turn is actively running.
    const promptPromise = svc.api.prompt(bot.id, 'Long running prompt')
    await vi.waitFor(async () => {
      const list = await svc.api.list()
      expect(list.bots.find((b) => b.id === bot.id)?.busy).toBe(true)
    })
    await expect(svc.api.newConversation(bot.id)).rejects.toThrow(/idle|stop/i)
    promptGate.resolve()
    await promptPromise
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
    })
    expect(svc.getDb()!.listMessages(bot.id).length).toBeGreaterThanOrEqual(2)

    // 2. Compacting guard: reject while manual compaction is running.
    const compactPromise = svc.api.compact(bot.id)
    await vi.waitFor(async () => {
      const list = await svc.api.list()
      expect(list.bots.find((b) => b.id === bot.id)?.compacting).toBe(true)
    })
    await expect(svc.api.newConversation(bot.id)).rejects.toThrow(/idle|stop/i)
    compactGate.resolve()
    await compactPromise
    expect(svc.getDb()!.listMessages(bot.id).length).toBeGreaterThanOrEqual(2)

    // 3. Degraded database guard: newer future schema version puts bots service into degraded mode.
    const degradedDir = await makeTempDir('opengit-new-conv-degraded-')
    const dbPath = path.join(degradedDir, 'bots.sqlite')
    const futureRaw = openSqliteConnection(dbPath)
    futureRaw.exec('PRAGMA user_version = 9999;')
    futureRaw.close()

    const degradedSvc = createBotsApi({
      backend: fakePi.backend,
      dataDir: () => degradedDir,
      toolCatalog: new BotToolRegistry(),
      emitEvent: () => undefined,
    })
    cleanups.push(() => degradedSvc.shutdown())
    const listInfo = await degradedSvc.api.list()
    expect(listInfo.degraded).toBeTruthy()
    await expect(degradedSvc.api.newConversation(bot.id)).rejects.toThrow(/degraded|unavailable|newer/i)
  })

  it('scopes New conversation strictly to the target bot or sub-bot without affecting other bots or channel events', async () => {
    const dir = await makeTempDir()
    const fakePi = createFakePiBackend()
    const svc = createBotsApi({
      backend: fakePi.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      emitEvent: () => undefined,
    })
    cleanups.push(() => svc.shutdown())

    const parent = await svc.api.create({
      name: 'ParentBot',
      about: '',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })
    const db = svc.getDb()!
    // Create two direct sub-bots under parent via DB + home setup.
    const subAId = 'bot-suba000001'
    const subBId = 'bot-subb000002'
    for (const [id, name] of [
      [subAId, 'SubA'],
      [subBId, 'SubB'],
    ] as const) {
      await fs.mkdir(path.join(dir, 'bots', id), { recursive: true })
      db.insertBot({
        id,
        name,
        parentBotId: parent.id,
        groupId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        about: 'Sub-bot',
        model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
        reasoningEffort: null,
        settings: { showThinkingAndTools: false },
        mcpServers: [],
        piSessionFile: null,
        greeted: false,
        lastMessage: null,
        lastMessageAt: null,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'teal',
        avatarEmoji: '🔧',
        avatarImageVersion: null,
      })
      db.appendChannelEvent({
        channelId: parent.id,
        type: 'bot.joined',
        actorBotId: parent.id,
        payload: { botId: id, botName: name, role: 'sub-bot' },
        at: Date.now(),
      })
    }

    await svc.api.prompt(parent.id, 'Parent history line')
    await svc.api.prompt(subAId, 'SubA history line')
    await svc.api.prompt(subBId, 'SubB history line')
    await vi.waitFor(async () => {
      expect((await svc.api.open(parent.id)).bot.busy).toBe(false)
      expect((await svc.api.open(subAId)).bot.busy).toBe(false)
      expect((await svc.api.open(subBId)).bot.busy).toBe(false)
    })

    const channelEventsBefore = (await svc.api.getChannel(parent.id)).totalEvents

    // Clear SubA only -> Parent and SubB and channel history remain intact!
    await svc.api.newConversation(subAId)
    expect(db.listMessages(subAId)).toHaveLength(0)
    expect(existsSync(path.join(dir, 'bots', subAId, BOT_CHAT_HISTORY_FILENAME))).toBe(false)
    expect(db.listMessages(parent.id).length).toBeGreaterThanOrEqual(2)
    expect(existsSync(path.join(dir, 'bots', parent.id, BOT_CHAT_HISTORY_FILENAME))).toBe(true)
    expect(db.listMessages(subBId).length).toBeGreaterThanOrEqual(2)
    expect(existsSync(path.join(dir, 'bots', subBId, BOT_CHAT_HISTORY_FILENAME))).toBe(true)
    expect((await svc.api.getChannel(parent.id)).totalEvents).toBe(channelEventsBefore)

    // Clear Parent -> SubB and channel history remain intact!
    await svc.api.newConversation(parent.id)
    expect(db.listMessages(parent.id)).toHaveLength(0)
    expect(db.listMessages(subBId).length).toBeGreaterThanOrEqual(2)
    expect((await svc.api.getChannel(parent.id)).totalEvents).toBe(channelEventsBefore)
  })

  it('handles transactional DB failure without touching files and handles partial file-cleanup failure safely without leaving orphaned DB rows', async () => {
    const dir = await makeTempDir()
    const removedPaths: string[] = []
    let failFirstAttachmentRemove = true

    const fakePi = createFakePiBackend()
    const svc = createBotsApi({
      backend: fakePi.backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      emitEvent: () => undefined,
      removeFile: async (target) => {
        if (failFirstAttachmentRemove && target.includes('attachments')) {
          failFirstAttachmentRemove = false
          throw new Error('EACCES: simulated locked attachment file')
        }
        removedPaths.push(target)
        await fs.rm(target, { force: true })
      },
    })
    cleanups.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'PartialCleanupBot',
      about: '',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })

    await svc.api.prompt(bot.id, 'Two attachments for cleanup resilience', {
      attachments: [
        { name: 'one.txt', mimeType: 'text/plain', data: Buffer.from('one').toString('base64') },
        { name: 'two.txt', mimeType: 'text/plain', data: Buffer.from('two').toString('base64') },
      ],
    })
    await vi.waitFor(async () => {
      expect((await svc.api.open(bot.id)).bot.busy).toBe(false)
    })

    const db = svc.getDb()!
    const chatHistoryPath = path.join(bot.homeDir, BOT_CHAT_HISTORY_FILENAME)
    expect(existsSync(chatHistoryPath)).toBe(true)

    // 1. Simulated DB failure: clearBotConversation throws -> files & messages stay untouched!
    const clearSpy = vi.spyOn(db, 'clearBotConversation').mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY: simulated DB failure')
    })
    await expect(svc.api.newConversation(bot.id)).rejects.toThrow(/SQLITE_BUSY/)
    clearSpy.mockRestore()
    expect(existsSync(chatHistoryPath)).toBe(true)
    expect(db.listMessages(bot.id).length).toBeGreaterThanOrEqual(2)
    expect(db.listAttachments(bot.id)).toHaveLength(2)

    // 2. Partial disk file failure: first attachment fs.rm throws, but DB rows are cleared cleanly,
    //    the second attachment AND chat-history.jsonl are STILL removed, and the call succeeds!
    const res = await svc.api.newConversation(bot.id)
    expect(res.deletedAttachments).toBe(2)
    expect(db.listMessages(bot.id)).toHaveLength(0)
    expect(db.listAttachments(bot.id)).toHaveLength(0)
    expect(existsSync(chatHistoryPath)).toBe(false)
    expect(removedPaths.some((p) => p.endsWith(BOT_CHAT_HISTORY_FILENAME))).toBe(true)
  })

  it('clears CLI-backed bot cli_session_id, cli_launch_config, messages, pins, and message attachments while preserving external Antigravity files, skill/unattached attachments, and recreating MCP on next launch', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-new-conv-cli-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)

    const svc = createBotsApi({
      backend: createFakePiBackend().backend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: {
        readyFallbackMs: 800,
        readyAfterOutputMs: 120,
        cancelGraceMs: 450,
        compactionTimeoutMs: 4_000,
        slashCommandSettleMs: 180,
        activeSyncPollMs: 60,
        submitDelayMs: 25,
      },
      emitEvent: () => undefined,
    })
    cleanups.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-conv-before-clear',
      turns: [
        {
          mcpCalls: [{ name: 'add_rule', args: { content: 'Preserve CLI rules across clears.' } }],
          response: 'Old CLI answer.',
        },
        {
          conversationId: 'agy-conv-after-clear',
          mcpCalls: [{ name: 'list_rules', args: {} }],
          response: 'Fresh CLI answer with MCP working.',
        },
      ],
    })

    const bot = await svc.api.create({
      name: 'CliBot',
      about: 'CLI test bot.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    // Save a skill with an attachment + send a prompt with a message attachment.
    await svc.api.saveSkill(bot.id, {
      name: 'cli-skill',
      description: 'Keep this skill.',
      content: 'Always verify output.',
      addAttachments: [{ name: 'skill-ref.txt', mimeType: 'text/plain', data: Buffer.from('skill-data').toString('base64') }],
    })

    await svc.api.prompt(bot.id, 'First CLI turn with message attachment', {
      attachments: [{ name: 'temp-clip.txt', mimeType: 'text/plain', data: Buffer.from('temp-data').toString('base64') }],
    })
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Old CLI answer'))).toBe(true)
      },
      { timeout: 6_000 },
    )

    const db = svc.getDb()!
    const oldTranscriptPath = path.join(bot.homeDir, '.fake-agy-transcripts', 'agy-conv-before-clear', 'transcript_full.jsonl')
    expect(existsSync(oldTranscriptPath)).toBe(true)
    expect(db.getBot(bot.id)?.cliSessionId).toBe('agy-conv-before-clear')

    const res = await svc.api.newConversation(bot.id)
    expect(res.previousCliSessionId).toBe('agy-conv-before-clear')
    expect(res.deletedAttachments).toBe(1)

    // CLI session ID & launch config cleared, messages cleared, message attachment deleted,
    // skill attachment + rule + skill + old Antigravity conversation file on disk preserved!
    expect(db.getBot(bot.id)?.cliSessionId).toBeNull()
    expect(db.getBot(bot.id)?.cliLaunchConfig).toBeNull()
    expect(db.listMessages(bot.id)).toHaveLength(0)
    expect((await svc.api.listAttachments(bot.id)).attachments.map((a) => a.originalName)).toEqual(['skill-ref.txt'])
    expect(existsSync(oldTranscriptPath)).toBe(true)

    // Next turn spawns fresh process WITHOUT `--conversation` and with recreated MCP bridge!
    await svc.api.prompt(bot.id, 'Fresh CLI turn after clear')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Fresh CLI answer with MCP working')),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )
    const procs = await fakeCli.readProcesses()
    expect(procs).toHaveLength(2)
    expect(procs[1].conversationArg).toBeNull()
    expect(db.getBot(bot.id)?.cliSessionId).toBe('agy-conv-after-clear')
  })
})
