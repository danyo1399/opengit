import { appendFileSync, mkdirSync, promises as fs } from 'node:fs'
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
import { BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { createQueuesService } from '../src/main/queues'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { resetsIdleCompactionAnchor, type BotCompactionResult } from '../src/shared/bots'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const BASE_TIME = Date.UTC(2026, 6, 1, 12, 0, 0)

const TEST_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: true,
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

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function flushFakeTime(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await vi.advanceTimersByTimeAsync(0)
}

interface SessionContextState {
  estimatedTokens: number
  alreadyCompacted: boolean
  hasHistory: boolean
}

function createFakeCompactionBackend(options?: {
  initialState?: (sessionId: string) => SessionContextState
  tokensPerTurn?: number
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    state: SessionContextState
    emit: (ev: AgentChatSessionEvent) => void
    executeTool: (name: string, args: Record<string, unknown>) => Promise<unknown>
  }) => Promise<void> | void
  onCompact?: (ctx: {
    sessionId: string
    customInstructions?: string
    state: SessionContextState
    emit: (ev: AgentChatSessionEvent) => void
  }) => Promise<BotCompactionResult>
}) {
  const states = new Map<string, SessionContextState>()
  const activeEmitBySession = new Map<string, (ev: AgentChatSessionEvent) => void>()
  const compactCalls: Array<{ sessionId: string; at: number; customInstructions?: string }> = []
  const promptCalls: Array<{ sessionId: string; message: string; at: number }> = []
  const callLog: string[] = []
  const disposedSessionIds: string[] = []
  const tokensPerTurn = options?.tokensPerTurn ?? 40_000

  const getState = (sessionId: string): SessionContextState => {
    let existing = states.get(sessionId)
    if (!existing) {
      existing = options?.initialState?.(sessionId) ?? {
        estimatedTokens: 0,
        alreadyCompacted: false,
        hasHistory: false,
      }
      states.set(sessionId, existing)
    }
    return existing
  }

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
      return { text: 'ok', model: TEST_MODEL }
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
      const sessionId = sessionOpts.sessionId ?? 'session'
      const toolsByName = new Map((sessionOpts.customTools ?? []).map((t) => [t.name, t]))
      let streaming = false
      const emit = (ev: AgentChatSessionEvent) => {
        for (const l of [...listeners]) l(ev)
      }
      activeEmitBySession.set(sessionId, emit)

      const executeTool = async (name: string, args: Record<string, unknown>) => {
        const tool = toolsByName.get(name)
        if (!tool) throw new Error(`Unknown tool: ${name}`)
        const res = await tool.execute(args, new AbortController().signal)
        if (res.isError) throw new Error(`Tool ${name} failed: ${res.text}`)
        return res
      }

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
          return { ...getState(sessionId) }
        },
        async compact(customInstructions) {
          const at = Date.now()
          const state = getState(sessionId)
          compactCalls.push({ sessionId, at, customInstructions })
          callLog.push(`compact:${sessionId}`)
          if (options?.onCompact) {
            return options.onCompact({ sessionId, customInstructions, state, emit })
          }
          const tokensBefore = state.estimatedTokens
          state.estimatedTokens = 10_000
          state.alreadyCompacted = true
          state.hasHistory = true
          emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…', transient: true })
          emit({
            type: 'notice',
            tone: 'info',
            text: `Compacted conversation (~${Math.round(tokensBefore / 1000)}k → ~10k tokens).`,
          })
          return { summary: 'Compacted summary', tokensBefore, estimatedTokensAfter: 10_000 }
        },
        async prompt(message) {
          const at = Date.now()
          const state = getState(sessionId)
          promptCalls.push({ sessionId, message, at })
          callLog.push(`prompt:${sessionId}:${message.replace(/^<turn-instructions>[\s\S]*?<\/turn-instructions>\s*/, '').slice(0, 40)}`)
          if (sessionOpts.sessionFile) {
            mkdirSync(path.dirname(sessionOpts.sessionFile), { recursive: true })
            appendFileSync(sessionOpts.sessionFile, JSON.stringify({ message, at }) + '\n', 'utf8')
          }
          streaming = true
          try {
            if (options?.onPrompt) {
              await options.onPrompt({ sessionId, message, state, emit, executeTool })
            } else {
              state.estimatedTokens += tokensPerTurn
              state.alreadyCompacted = false
              state.hasHistory = true
              emit({ type: 'text', delta: `Reply (${at})` })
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
          disposedSessionIds.push(sessionId)
          if (activeEmitBySession.get(sessionId) === emit) {
            activeEmitBySession.delete(sessionId)
          }
          streaming = false
          listeners.clear()
        },
      }
    },
  }

  return {
    backend,
    getState,
    emitForSession: (sessionId: string, ev: AgentChatSessionEvent) => activeEmitBySession.get(sessionId)?.(ev),
    compactCalls,
    promptCalls,
    callLog,
    disposedSessionIds,
  }
}

function createHarness(
  dataDir: string,
  fake: ReturnType<typeof createFakeCompactionBackend>,
  opts?: {
    initialBotsSettings?: Partial<typeof DEFAULT_BOTS_SETTINGS>
    idleSessionDisposeMs?: number
    antigravityCliBin?: string | null
  },
) {
  const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
  sharedDb.open()
  const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
  queues.start()
  let managerRef: ReturnType<typeof createBotsApi> | null = null
  const manager = createBotsApi({
    backend: fake.backend,
    dataDir: () => dataDir,
    queues,
    toolCatalog: new BotToolRegistry(),
    idleSessionDisposeMs: opts?.idleSessionDisposeMs ?? 0,
    antigravityCliBin: opts?.antigravityCliBin,
    getRoutineService: () =>
      ({
        onRoutineTurnSettled(runId: string) {
          managerRef?.getDb()?.updateRoutineRun(runId, {
            status: 'succeeded',
            finishedAt: Date.now(),
          })
        },
      }) as never,
    initialBotsSettings: {
      ...DEFAULT_BOTS_SETTINGS,
      resumeCompactIdleMs: HOUR,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: true,
      recordAiExchanges: false,
      recordAiMetrics: false,
      ...opts?.initialBotsSettings,
    },
    emitEvent: () => undefined,
  })
  managerRef = manager
  const shutdown = async () => {
    await manager.shutdown()
    await queues.shutdown()
    sharedDb.close()
  }
  cleanups.push(shutdown)
  return { manager, queues, sharedDb, shutdown }
}

function routineInput(
  manager: ReturnType<typeof createBotsApi>,
  botId: string,
  runId: string,
  label = 'Health check',
) {
  const store = manager.getDb()!
  const routineId = `rtn-health-${botId}`
  const nowMs = Date.now()
  if (!store.getRoutine(routineId)) {
    store.createRoutine({
      id: routineId,
      botId,
      name: label,
      instructions: `Run ${label}`,
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '*/30 * * * *',
      enabled: true,
      nextRunAt: nowMs + 30 * MINUTE,
      createdAt: nowMs,
      updatedAt: nowMs,
    })
  }
  store.createRoutineRun({
    id: runId,
    routineId,
    scheduledFor: nowMs,
    attempt: 1,
    maxAttempts: 3,
    status: 'running',
    triggerKind: 'scheduled',
    startedAt: nowMs,
  })
  return {
    botId,
    routineId,
    runId,
    text: `Routine tick: ${runId}`,
    origin: {
      kind: 'system' as const,
      source: 'routine',
      label: `Routine: ${label}`,
      routineId,
      routineName: label,
      runId,
      attempt: 1,
      maxAttempts: 3,
      triggerKind: 'scheduled' as const,
    },
  }
}

describe('Dedicated idle-compaction anchor (issue #174)', () => {
  it('classifies user and interactive bot origins as resetting the anchor, and all system origins as non-resetting', () => {
    expect(resetsIdleCompactionAnchor(undefined)).toBe(true)
    expect(resetsIdleCompactionAnchor(null)).toBe(true)
    expect(resetsIdleCompactionAnchor({ kind: 'user' })).toBe(true)
    expect(resetsIdleCompactionAnchor({ kind: 'bot', botId: 'bot-1111111111', botName: 'Peer' })).toBe(true)
    expect(
      resetsIdleCompactionAnchor({
        kind: 'bot',
        botId: 'bot-1111111111',
        botName: 'Worker',
        channelId: 'bot-0000000000',
        channelSeq: 4,
      }),
    ).toBe(true)

    expect(resetsIdleCompactionAnchor({ kind: 'system', source: 'routine', routineId: 'rtn-1' })).toBe(false)
    expect(resetsIdleCompactionAnchor({ kind: 'system', source: 'background-job', label: 'Background job' })).toBe(
      false,
    )
    expect(resetsIdleCompactionAnchor({ kind: 'system', source: 'cli-agent-watch', label: 'CLI agent' })).toBe(false)
    expect(
      resetsIdleCompactionAnchor({
        kind: 'system',
        source: 'channel-settle',
        channelId: 'bot-0000000000',
        channelSeq: 5,
      }),
    ).toBe(false)
    expect(resetsIdleCompactionAnchor({ kind: 'system', label: 'Other system notice' })).toBe(false)
  })

  it('migrates bots.sqlite v25 -> v26 forward-only, backfilling idle_compaction_anchor_at from last_message_at', async () => {
    const dir = await createTempDir('opengit-bots-v26-mig-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // Seed a real v25 database by opening current schema then rolling back to v25 layout.
    const seed = openBotsDb(dbPath)
    seed.insertBot({
      id: 'bot-aaaaaaaaaa',
      name: 'Active Bot',
      createdAt: 1000,
      updatedAt: 2000,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: true,
      lastMessage: 'Hello',
      lastMessageAt: 5_000,
      unread: 0,
    })
    seed.insertBot({
      id: 'bot-bbbbbbbbbb',
      name: 'Fresh Bot',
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
    seed.close()

    // Strip the v26 column and reset user_version to 25 to simulate an authentic v25 database.
    const raw = openSqliteConnection(dbPath)
    raw.exec('ALTER TABLE bots DROP COLUMN idle_compaction_anchor_at;')
    raw.exec('PRAGMA user_version = 25;')
    raw.close()

    const migrated = openBotsDb(dbPath)
    cleanups.push(() => migrated.close())
    expect(BOTS_SCHEMA_VERSION).toBe(31)
    expect(migrated.getSchemaVersion()).toBe(31)

    const active = migrated.getBot('bot-aaaaaaaaaa')
    const fresh = migrated.getBot('bot-bbbbbbbbbb')
    expect(active?.lastMessageAt).toBe(5_000)
    expect(active?.idleCompactionAnchorAt).toBe(5_000)
    expect(fresh?.lastMessageAt).toBeNull()
    expect(fresh?.idleCompactionAnchorAt).toBeNull()

    // setIdleCompactionAnchor updates only the anchor without altering UI message timestamps or updatedAt.
    expect(migrated.setIdleCompactionAnchor('bot-aaaaaaaaaa', 9_999)).toBe(true)
    const afterAnchorOnly = migrated.getBot('bot-aaaaaaaaaa')
    expect(afterAnchorOnly?.idleCompactionAnchorAt).toBe(9_999)
    expect(afterAnchorOnly?.lastMessageAt).toBe(5_000)
    expect(afterAnchorOnly?.updatedAt).toBe(2000)
  })

  it('compacts a 30-minute routine bot at ~60 minutes and again only after another 60-minute interval (with or without prior user turns)', async () => {
    vi.useFakeTimers({ now: BASE_TIME })
    const dir = await createTempDir('opengit-anchor-cadence-')
    const fake = createFakeCompactionBackend({ tokensPerTurn: 120_000 })
    const { manager } = createHarness(dir, fake)

    // Bot A starts with a user turn; Bot B receives ONLY automated routine wakes.
    const botA = await manager.api.create({ name: 'Routine With User', about: '' })
    const botB = await manager.api.create({ name: 'Routine Only', about: '' })

    // t = 0m: user turn on Bot A, first routine on Bot B.
    await manager.api.prompt(botA.id, 'Initial user prompt')
    await manager.deliverRoutineTrigger(routineInput(manager, botB.id, 'run-b-0'))
    await flushFakeTime(0)

    expect(manager.getDb()?.getBot(botA.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)
    expect(manager.getDb()?.getBot(botB.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)
    expect(fake.compactCalls).toHaveLength(0)

    // t = 30m: routine ticks on both bots must NOT reset anchors and must NOT compact yet.
    await flushFakeTime(30 * MINUTE)
    await manager.deliverRoutineTrigger(routineInput(manager, botA.id, 'run-a-30'))
    await manager.deliverRoutineTrigger(routineInput(manager, botB.id, 'run-b-30'))
    await flushFakeTime(0)

    expect(fake.compactCalls).toHaveLength(0)
    expect(manager.getDb()?.getBot(botA.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)
    expect(manager.getDb()?.getBot(botB.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)
    // UI lastMessageAt still updated for the routine reply!
    expect(manager.getDb()?.getBot(botA.id)?.lastMessageAt).toBe(BASE_TIME + 30 * MINUTE)
    expect(manager.getDb()?.getBot(botB.id)?.lastMessageAt).toBe(BASE_TIME + 30 * MINUTE)

    // t = 60m: proactive compaction fires once for each bot and resets each anchor to t = 60m.
    await flushFakeTime(30 * MINUTE)
    expect(fake.compactCalls.filter((c) => c.sessionId === botA.id)).toHaveLength(1)
    expect(fake.compactCalls.filter((c) => c.sessionId === botB.id)).toHaveLength(1)
    expect(manager.getDb()?.getBot(botA.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 60 * MINUTE)
    expect(manager.getDb()?.getBot(botB.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 60 * MINUTE)

    // t = 90m: next 30m routines run and add tokens again, but 30m < 60m -> must NOT compact.
    await flushFakeTime(30 * MINUTE)
    await manager.deliverRoutineTrigger(routineInput(manager, botA.id, 'run-a-90'))
    await manager.deliverRoutineTrigger(routineInput(manager, botB.id, 'run-b-90'))
    await flushFakeTime(0)

    expect(fake.compactCalls.filter((c) => c.sessionId === botA.id)).toHaveLength(1)
    expect(fake.compactCalls.filter((c) => c.sessionId === botB.id)).toHaveLength(1)
    expect(manager.getDb()?.getBot(botA.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 60 * MINUTE)
    expect(manager.getDb()?.getBot(botB.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 60 * MINUTE)

    // t = 120m: second compaction occurs after a full second 60m interval, resetting anchor to t = 120m.
    await flushFakeTime(30 * MINUTE)
    expect(fake.compactCalls.filter((c) => c.sessionId === botA.id)).toHaveLength(2)
    expect(fake.compactCalls.filter((c) => c.sessionId === botB.id)).toHaveLength(2)
    expect(manager.getDb()?.getBot(botA.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 120 * MINUTE)
    expect(manager.getDb()?.getBot(botB.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 120 * MINUTE)
  })

  it('excludes routine, background-job, CLI-watch, and channel-settle wakes from resetting the anchor while user, direct bot-to-bot, and channel turns reset it', async () => {
    vi.useFakeTimers({ now: BASE_TIME })
    const dir = await createTempDir('opengit-anchor-origins-')
    let targetTurnGate: Deferred<void> | null = null
    const fake = createFakeCompactionBackend({
      tokensPerTurn: 120_000,
      onPrompt: async ({ sessionId, message, state, emit, executeTool }) => {
        state.estimatedTokens += 120_000
        state.alreadyCompacted = false
        state.hasHistory = true
        if (message.startsWith('SEND_DIRECT:')) {
          const targetId = message.slice('SEND_DIRECT:'.length)
          await executeTool('message_bot', { botId: targetId, text: 'Direct hello from peer' })
        } else if (message.startsWith('SEND_CHANNEL:')) {
          await executeTool('post_channel_message', {
            text: '@TargetBot please check this channel update',
          })
        } else if (message.includes('please check this channel update')) {
          await executeTool('respond_to_channel_message', { noResponse: true })
        } else if (message.includes('Direct hello from peer')) {
          await executeTool('respond_to_message', { noResponse: true })
        }
        emit({ type: 'text', delta: `Handled by ${sessionId}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
        if (sessionId === targetIdRef) {
          targetTurnGate?.resolve()
          targetTurnGate = null
        }
      },
    })
    let targetIdRef = ''
    const { manager } = createHarness(dir, fake)

    const target = await manager.api.create({ name: 'TargetBot', about: '' })
    targetIdRef = target.id
    const peer = await manager.api.create({ name: 'PeerBot', about: '' })

    // Seed a direct sub-bot owned by `target` so we can send a real channel mention from sub-bot -> owner.
    const store = manager.getDb()!
    const subBotId = 'bot-sub1111111'
    store.insertBot({
      id: subBotId,
      name: 'SubWorker',
      parentBotId: target.id,
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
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

    // t = 0m: initial user turn sets anchor = 0m.
    await manager.api.prompt(target.id, 'User hello')
    await flushFakeTime(0)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)

    // t = 15m: routine wake does NOT reset anchor.
    await flushFakeTime(15 * MINUTE)
    await manager.deliverRoutineTrigger(routineInput(manager, target.id, 'rtn-15'))
    await flushFakeTime(0)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)
    expect(store.getBot(target.id)?.lastMessageAt).toBe(BASE_TIME + 15 * MINUTE)

    // t = 30m: background-job completion wake does NOT reset anchor.
    await flushFakeTime(15 * MINUTE)
    await manager.deliverBackgroundJobWake(target.id, [
      {
        botId: target.id,
        botName: target.name,
        jobId: 'job-1',
        command: 'pnpm test',
        cwd: '/repo',
        state: 'done',
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 10 * MINUTE,
        outputBytes: 10,
        truncated: false,
        outputPreview: 'All passed',
        outputPath: null,
        error: null,
        cancelReason: null,
        finishedAt: BASE_TIME + 30 * MINUTE,
      },
    ])
    await flushFakeTime(0)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)
    expect(store.getBot(target.id)?.lastMessageAt).toBe(BASE_TIME + 30 * MINUTE)

    // t = 40m: CLI-agent watch wake does NOT reset anchor.
    await flushFakeTime(10 * MINUTE)
    await manager.deliverCliAgentWatchWake(target.id, [
      {
        watchId: 'watch-1',
        botId: target.id,
        cliAgentId: 'cli-1',
        harnessId: 'codex',
        agentName: 'Builder CLI',
        sessionName: 'Builder CLI',
        taskPreview: 'Build feature',
        repoPath: '/repo',
        worktreePath: null,
        cwd: '/repo',
        branch: 'main',
        until: 'attention',
        outcome: 'completed',
        timedOut: false,
        triggerReason: 'Agent finished its turn.',
        status: 'idle',
        lifecycle: 'idle',
        liveActivity: null,
        exitCode: 0,
        exitReason: null,
        resumable: true,
        recordingEnabled: true,
        messageCount: 2,
        durationMs: 60_000,
        firedAt: BASE_TIME + 40 * MINUTE,
        latestTurnCompletion: null,
        finalAssistantMessage: {
          messageId: 1,
          text: 'Build succeeded.',
          truncated: false,
          at: BASE_TIME + 40 * MINUTE,
        },
      },
    ])
    await flushFakeTime(0)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)
    expect(store.getBot(target.id)?.lastMessageAt).toBe(BASE_TIME + 40 * MINUTE)

    // t = 50m: channel-settle system wake does NOT reset anchor.
    await flushFakeTime(10 * MINUTE)
    await manager.api.prompt(target.id, 'Channel settle notice', {
      origin: {
        kind: 'system',
        source: 'channel-settle',
        label: 'Channel settle',
        channelId: target.id,
        channelSeq: 3,
      },
    })
    await flushFakeTime(0)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)
    expect(store.getBot(target.id)?.lastMessageAt).toBe(BASE_TIME + 50 * MINUTE)

    // t = 60m: proactive compaction fires right on schedule despite 4 automated wakes!
    await flushFakeTime(10 * MINUTE)
    expect(fake.compactCalls.filter((c) => c.sessionId === target.id)).toHaveLength(1)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 60 * MINUTE)

    // t = 80m: interactive USER turn resets anchor to t = 80m.
    await flushFakeTime(20 * MINUTE)
    await manager.api.prompt(target.id, 'User follow-up')
    await flushFakeTime(0)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 80 * MINUTE)

    // t = 110m (50m after compaction, 30m after user): direct bot-to-bot message resets anchor to t = 110m.
    await flushFakeTime(30 * MINUTE)
    targetTurnGate = deferred<void>()
    await manager.api.prompt(peer.id, `SEND_DIRECT:${target.id}`)
    await targetTurnGate.promise
    await flushFakeTime(0)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 110 * MINUTE)

    // t = 140m (60m after user turn, only 30m after direct bot turn): must NOT compact yet!
    await flushFakeTime(30 * MINUTE)
    expect(fake.compactCalls.filter((c) => c.sessionId === target.id)).toHaveLength(1)

    // t = 150m: interactive channel message (`post_channel_message`) resets anchor to t = 150m.
    await flushFakeTime(10 * MINUTE)
    targetTurnGate = deferred<void>()
    await manager.api.prompt(subBotId, `SEND_CHANNEL:${target.id}`)
    await targetTurnGate.promise
    await flushFakeTime(0)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 150 * MINUTE)

    // t = 170m (60m after direct bot turn, only 20m after channel message): must NOT compact yet!
    await flushFakeTime(20 * MINUTE)
    expect(fake.compactCalls.filter((c) => c.sessionId === target.id)).toHaveLength(1)

    // t = 210m (60m after channel message): now compacts!
    await flushFakeTime(40 * MINUTE)
    expect(fake.compactCalls.filter((c) => c.sessionId === target.id)).toHaveLength(2)
    expect(store.getBot(target.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 210 * MINUTE)
  })

  it('resets anchor on successful compaction, preserves anchor and attempt guard on failed attempts across wakes/disposal, and does not block after token-floor skips', async () => {
    vi.useFakeTimers({ now: BASE_TIME })
    const dir = await createTempDir('opengit-anchor-fail-skip-')
    let shouldFailCompaction = false
    let nextTurnTokens = 40_000
    const fake = createFakeCompactionBackend({
      onPrompt: async ({ state, emit }) => {
        state.estimatedTokens += nextTurnTokens
        state.alreadyCompacted = false
        state.hasHistory = true
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onCompact: async ({ state, emit }) => {
        if (shouldFailCompaction) {
          emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…', transient: true })
          emit({ type: 'notice', tone: 'error', text: 'Compaction failed: upstream 500' })
          throw new Error('upstream 500')
        }
        const before = state.estimatedTokens
        state.estimatedTokens = 10_000
        state.alreadyCompacted = true
        emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…', transient: true })
        emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~120k → ~10k tokens).' })
        return { summary: 'ok', tokensBefore: before, estimatedTokensAfter: 10_000 }
      },
    })
    const { manager } = createHarness(dir, fake, { idleSessionDisposeMs: 15 * MINUTE })
    const bot = await manager.api.create({ name: 'GuardBot', about: '' })
    const store = manager.getDb()!

    // t = 0m: user turn produces 40k tokens (< 100k floor). Anchor = 0m.
    await manager.api.prompt(bot.id, 'Small turn')
    await flushFakeTime(0)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)

    // t = 60m: below token floor -> skipped! Anchor MUST NOT advance.
    await flushFakeTime(60 * MINUTE)
    expect(fake.compactCalls).toHaveLength(0)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)

    // t = 90m: routine adds 90k tokens (total 130k >= 100k) and settles.
    // Because the prior skip did NOT advance the anchor or set an attempt guard, proactive compaction runs immediately!
    await flushFakeTime(30 * MINUTE)
    nextTurnTokens = 90_000
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'rtn-grow-90'))
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(1)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 90 * MINUTE)

    // t = 120m: routine adds 110k tokens (total 120k), anchor stays 90m.
    await flushFakeTime(30 * MINUTE)
    nextTurnTokens = 110_000
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'rtn-120'))
    await flushFakeTime(0)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 90 * MINUTE)

    // t = 150m: proactive compaction attempts for anchor=90m and FAILS!
    shouldFailCompaction = true
    await flushFakeTime(30 * MINUTE)
    expect(fake.compactCalls).toHaveLength(2)
    // Anchor MUST NOT advance on failure.
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 90 * MINUTE)

    // t = 165m: idle disposal is NOT deadlocked by the failed attempt (live session disposes cleanly).
    await flushFakeTime(15 * MINUTE)
    expect(manager.getLiveSessionStats().activeCount).toBe(0)

    // t = 180m & t = 210m: repeated automated wakes (even after disposal!) must NOT trigger tight retry loops for the same anchor=90m!
    await flushFakeTime(15 * MINUTE)
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'rtn-180'))
    await flushFakeTime(0)
    await flushFakeTime(30 * MINUTE)
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'rtn-210'))
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(2)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 90 * MINUTE)

    // t = 220m: manual compact failure also does NOT advance anchor.
    await flushFakeTime(10 * MINUTE)
    await expect(manager.api.compact(bot.id)).rejects.toThrow('upstream 500')
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 90 * MINUTE)

    // t = 225m: manual compact success DOES advance anchor and clear the attempt guard!
    shouldFailCompaction = false
    await flushFakeTime(5 * MINUTE)
    await manager.api.compact(bot.id)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 225 * MINUTE)

    // t = 240m: user turn resets anchor to 240m; t = 300m: proactive compaction succeeds cleanly!
    await flushFakeTime(15 * MINUTE)
    await manager.api.prompt(bot.id, 'User reset')
    await flushFakeTime(0)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 240 * MINUTE)
    await flushFakeTime(60 * MINUTE)
    expect(fake.compactCalls).toHaveLength(5)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 300 * MINUTE)

    // Pi SDK auto-compaction notice (while session.compacting is false) resets anchor on success, not on cancel/error.
    await flushFakeTime(10 * MINUTE)
    fake.emitForSession(bot.id, { type: 'notice', tone: 'info', text: 'Compaction cancelled.' })
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 300 * MINUTE)
    fake.emitForSession(bot.id, { type: 'notice', tone: 'error', text: 'Compaction failed: rate limit' })
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 300 * MINUTE)
    fake.emitForSession(bot.id, { type: 'notice', tone: 'info', text: 'Compacted conversation (~180k → ~12k tokens).' })
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 310 * MINUTE)
  })

  it('runs lazy compact-on-resume before dispatching an automated wake when due and proactiveIdleCompact is disabled', async () => {
    vi.useFakeTimers({ now: BASE_TIME })
    const dir = await createTempDir('opengit-anchor-lazy-')
    const fake = createFakeCompactionBackend({ tokensPerTurn: 120_000 })
    const { manager } = createHarness(dir, fake, {
      initialBotsSettings: { proactiveIdleCompact: false },
    })

    const bot = await manager.api.create({ name: 'LazyBot', about: '' })
    const store = manager.getDb()!

    // t = 0m: initial user turn.
    await manager.api.prompt(bot.id, 'Initial prompt')
    await flushFakeTime(0)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)

    // t = 30m: routine runs without compaction (< 60m) and does NOT reset anchor.
    await flushFakeTime(30 * MINUTE)
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'rtn-30'))
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(0)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)

    // t = 65m: with proactiveIdleCompact=false, NO background compaction ran while idle.
    await flushFakeTime(35 * MINUTE)
    expect(fake.compactCalls).toHaveLength(0)

    // Now an automated routine wake arrives at t = 65m -> MUST compact BEFORE dispatching the routine prompt!
    fake.callLog.length = 0
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'rtn-65'))
    await flushFakeTime(0)

    expect(fake.compactCalls).toHaveLength(1)
    expect(fake.callLog[0]).toBe(`compact:${bot.id}`)
    expect(fake.callLog[1]).toContain(`prompt:${bot.id}:`)
    expect(fake.callLog[1]).toContain('rtn-65')
    // Anchor reset to compaction completion time (65m), NOT reset again by the routine itself.
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 65 * MINUTE)

    // t = 95m (30m after compaction): next routine dispatches directly without compacting.
    await flushFakeTime(30 * MINUTE)
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'rtn-95'))
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(1)

    // t = 125m (60m after compaction): next automated wake (background-job) compacts before dispatch!
    await flushFakeTime(30 * MINUTE)
    fake.callLog.length = 0
    await manager.deliverBackgroundJobWake(bot.id, [
      {
        botId: bot.id,
        botName: bot.name,
        jobId: 'job-125',
        command: 'echo hi',
        cwd: '/repo',
        state: 'done',
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: MINUTE,
        outputBytes: 2,
        truncated: false,
        outputPreview: 'hi',
        outputPath: null,
        error: null,
        cancelReason: null,
        finishedAt: BASE_TIME + 125 * MINUTE,
      },
    ])
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(2)
    expect(fake.callLog[0]).toBe(`compact:${bot.id}`)
    expect(fake.callLog[1]).toContain(`prompt:${bot.id}:`)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 125 * MINUTE)
  })

  it('never compacts mid-turn during an active automated turn and evaluates again once the turn settles', async () => {
    vi.useFakeTimers({ now: BASE_TIME })
    const dir = await createTempDir('opengit-anchor-midturn-')
    let holdGate: Deferred<void> | null = null
    const fake = createFakeCompactionBackend({
      onPrompt: async ({ message, state, emit }) => {
        state.estimatedTokens += 120_000
        state.alreadyCompacted = false
        state.hasHistory = true
        if (message.includes('long-running') && holdGate) {
          await holdGate.promise
        }
        emit({ type: 'text', delta: `Done: ${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const { manager } = createHarness(dir, fake)
    const bot = await manager.api.create({ name: 'MidTurnBot', about: '' })
    const store = manager.getDb()!

    // t = 0m: user turn sets anchor = 0m.
    await manager.api.prompt(bot.id, 'Start')
    await flushFakeTime(0)

    // t = 55m: long-running routine starts (< 60m -> dispatches without compacting).
    await flushFakeTime(55 * MINUTE)
    holdGate = deferred<void>()
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'long-running-1'))
    await flushFakeTime(0)

    // t = 65m (5m PAST threshold while routine is still active): MUST NOT compact mid-turn!
    await flushFakeTime(10 * MINUTE)
    expect(fake.compactCalls).toHaveLength(0)

    // Settle the active routine at t = 65m -> proactive compaction evaluates and runs right after settle!
    holdGate.resolve()
    holdGate = null
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(1)
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 65 * MINUTE)

    // Now verify when a second automated wake is ALREADY queued during an active automated turn
    // crossing the threshold (with proactiveIdleCompact disabled): no mid-turn compaction, then
    // lazy resume compacts BEFORE dispatching the queued wake once the active turn settles.
    manager.syncBotsSettings({
      ...DEFAULT_BOTS_SETTINGS,
      resumeCompactIdleMs: HOUR,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
    })

    // t = 120m (55m after 65m anchor): second long-running routine starts.
    await flushFakeTime(55 * MINUTE)
    holdGate = deferred<void>()
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'long-running-2'))
    await flushFakeTime(0)

    // t = 128m (63m after 65m anchor): another automated wake queues behind the active routine.
    await flushFakeTime(8 * MINUTE)
    await manager.deliverRoutineTrigger(routineInput(manager, bot.id, 'queued-after-long'))
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(1)

    // Settle the active routine at t = 128m -> lazy resume compacts BEFORE dispatching `queued-after-long`!
    fake.callLog.length = 0
    holdGate.resolve()
    holdGate = null
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(2)
    expect(fake.callLog[0]).toBe(`compact:${bot.id}`)
    expect(fake.callLog[1]).toContain('queued-after-long')
    expect(store.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 128 * MINUTE)
  })

  it('persists anchor across idle live-session disposal and app restart without eager startup hydration', async () => {
    vi.useFakeTimers({ now: BASE_TIME })
    const dir = await createTempDir('opengit-anchor-persist-')
    let tokensForTurn = 50_000
    const fake1 = createFakeCompactionBackend({
      onPrompt: async ({ state, emit }) => {
        state.estimatedTokens += tokensForTurn
        state.alreadyCompacted = false
        state.hasHistory = true
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const h1 = createHarness(dir, fake1, { idleSessionDisposeMs: 15 * MINUTE })
    const bot = await h1.manager.api.create({ name: 'PersistBot', about: '' })

    // t = 0m: user turn (50k tokens < 100k floor so idle disposal is permitted after 15m).
    await h1.manager.api.prompt(bot.id, 'Initial')
    await flushFakeTime(0)
    expect(h1.manager.getDb()?.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME)

    // t = 15m: idle live session is safely disposed.
    await flushFakeTime(15 * MINUTE)
    expect(h1.manager.getLiveSessionStats().activeCount).toBe(0)
    expect(fake1.disposedSessionIds).toContain(bot.id)

    // t = 30m: routine rehydrates session, loads persisted anchor = 0m from SQLite, grows tokens to 120k.
    await flushFakeTime(15 * MINUTE)
    tokensForTurn = 70_000
    await h1.manager.deliverRoutineTrigger(routineInput(h1.manager, bot.id, 'rtn-after-dispose'))
    await flushFakeTime(0)
    expect(h1.manager.getLiveSessionStats().sessions[0]?.idleCompactionAnchorAt).toBe(BASE_TIME)
    expect(fake1.compactCalls).toHaveLength(0)

    // t = 45m: disposal MUST NOT preempt due proactive compaction scheduled for t = 60m!
    await flushFakeTime(15 * MINUTE)
    expect(h1.manager.getLiveSessionStats().activeCount).toBe(1)

    // t = 60m: proactive compaction fires on schedule and persists anchor = 60m!
    await flushFakeTime(15 * MINUTE)
    expect(fake1.compactCalls).toHaveLength(1)
    expect(h1.manager.getDb()?.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 60 * MINUTE)

    // Shut down manager (simulate app restart) at t = 65m.
    await flushFakeTime(5 * MINUTE)
    await h1.shutdown()

    // Restart at t = 125m (65m after persisted compaction anchor = 60m).
    await flushFakeTime(60 * MINUTE)
    const fake2 = createFakeCompactionBackend({
      initialState: () => ({
        estimatedTokens: 130_000,
        alreadyCompacted: false,
        hasHistory: true,
      }),
    })
    const h2 = createHarness(dir, fake2, { idleSessionDisposeMs: 15 * MINUTE })
    await flushFakeTime(0)

    // Startup MUST NOT eagerly hydrate idle bots just to arm timers.
    expect(h2.manager.getLiveSessionStats().activeCount).toBe(0)
    expect(h2.manager.getDb()?.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 60 * MINUTE)

    // Delivering a routine wake at t = 125m rehydrates, evaluates persisted anchor = 60m (65m >= 60m),
    // and compacts BEFORE dispatching the routine!
    await h2.manager.deliverRoutineTrigger(routineInput(h2.manager, bot.id, 'rtn-after-restart'))
    await flushFakeTime(0)
    expect(fake2.compactCalls).toHaveLength(1)
    expect(fake2.callLog[0]).toBe(`compact:${bot.id}`)
    expect(fake2.callLog[1]).toContain('rtn-after-restart')
    expect(h2.manager.getDb()?.getBot(bot.id)?.idleCompactionAnchorAt).toBe(BASE_TIME + 125 * MINUTE)
  })

  it('respects resumeCompactIdleMs = 0, proactiveIdleCompact = false, and keeps Pi compaction disabled for CLI-backed bots', async () => {
    vi.useFakeTimers({ now: BASE_TIME })
    const dir = await createTempDir('opengit-anchor-settings-cli-')
    const fake = createFakeCompactionBackend({ tokensPerTurn: 150_000 })
    const { manager } = createHarness(dir, fake, {
      initialBotsSettings: {
        resumeCompactIdleMs: 0,
        resumeCompactMinTokens: 100_000,
        proactiveIdleCompact: true,
      },
      antigravityCliBin: null,
    })

    const piBot = await manager.api.create({ name: 'DisabledBot', about: '' })
    const cliBot = await manager.api.create({
      name: 'CliBot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    // 1. Threshold = 0 disables both proactive and lazy idle compaction.
    await manager.api.prompt(piBot.id, 'Turn 1')
    await flushFakeTime(0)
    await flushFakeTime(120 * MINUTE)
    expect(fake.compactCalls).toHaveLength(0)

    await manager.deliverRoutineTrigger(routineInput(manager, piBot.id, 'rtn-disabled'))
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(0)

    // 2. Enabling threshold with proactiveIdleCompact=false arms ZERO background timers,
    //    but lazy compact-on-resume runs on the next wake using the preserved anchor (0m).
    manager.syncBotsSettings({
      ...DEFAULT_BOTS_SETTINGS,
      resumeCompactIdleMs: HOUR,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
    })
    await flushFakeTime(60 * MINUTE)
    expect(fake.compactCalls).toHaveLength(0)

    await manager.deliverRoutineTrigger(routineInput(manager, piBot.id, 'rtn-lazy-now'))
    await flushFakeTime(0)
    expect(fake.compactCalls).toHaveLength(1)

    // 3. CLI-backed bots never invoke Pi compaction APIs; empty CLI bots reject manual compaction cleanly.
    await expect(manager.api.compact(cliBot.id)).rejects.toThrow(/nothing to compact/i)
    manager.syncBotsSettings({
      ...DEFAULT_BOTS_SETTINGS,
      resumeCompactIdleMs: HOUR,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: true,
    })
    await flushFakeTime(120 * MINUTE)
    expect(fake.compactCalls.filter((c) => c.sessionId === cliBot.id)).toHaveLength(0)
  })
})
