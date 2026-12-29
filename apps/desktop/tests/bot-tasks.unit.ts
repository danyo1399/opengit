/**
 * Comprehensive unit tests for Issue #187: Unified per-bot Tasks domain,
 * durable wait tasks (direct + channel), source adapters, precision-scoped
 * cancellation, authorization matrix, bot tools + MCP bridge, lifecycle
 * (New conversation, bot deletion, startup reconciliation), Desktop store,
 * and Remote Web REST/SSE sanitization.
 */
import { promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_TASK_KINDS,
  BOT_TASK_STATUSES,
  buildBotActiveTasksSummary,
  buildCancelTaskConfirmationCopy,
  defaultBotSettings,
  formatBotActiveTasksTooltip,
  formatBotTaskId,
  parseBotTaskId,
  sanitizeBotTaskDisplayText,
  type BotSummary,
  type BotTaskSummary,
} from '../src/shared/bots'
import {
  REMOTE_WEB_COOKIE_NAME,
  REMOTE_WEB_CSRF_HEADER,
  REMOTE_WEB_HOST,
  sanitizeBotSummaryForWeb,
  sanitizeBotTasksListForWeb,
  sanitizeBotTaskSummaryForWeb,
} from '../src/shared/remoteWeb'
import type {
  AgentBeforeSettleOutcome,
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { createBotTasksService } from '../src/main/botTasks'
import { BOT_TASK_MUTATING_TOOL_NAMES, BOT_TASK_READ_TOOL_NAMES, registerBotTaskTools } from '../src/main/botTaskTools'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createCliAgentWatchService } from '../src/main/cliAgentWatches'
import { createWorkflowsService } from '../src/main/workflows'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { BOT_COMMAND_JOB_KIND } from '../src/main/botBackgroundJobs'
import type { CliAgentRecord } from '../src/shared/cliAgents'
import type { CliAgentRuntimeSnapshot } from '../src/main/cliAgentRuntime'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-tasks-unit-'): Promise<string> {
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
  images: true,
}

function createControlledBackend(options: {
  onPrompt: (ctx: {
    botId: string
    message: string
    personaPrompt: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (
      toolName: string,
      args: Record<string, unknown>,
      toolCallId?: string,
    ) => Promise<{ text: string; blocked?: boolean; isError?: boolean; details?: unknown }>
    signal: AbortSignal
  }) => Promise<AgentBeforeSettleOutcome | void> | AgentBeforeSettleOutcome | void
}) {
  const promptHistory: Array<{ botId: string; message: string; personaPrompt: string }> = []
  const abortedBotIds: string[] = []
  let seq = 0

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
    async createChatSession(sessionOptions): Promise<AgentChatSessionHandle> {
      const botId = sessionOptions.sessionId ?? path.basename(sessionOptions.cwd)
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let personaPrompt = sessionOptions.personaPrompt ?? ''
      let streaming = false
      let currentAbort: AbortController | null = null
      let toolMap = new Map(
        (sessionOptions.customTools ?? []).map((t) => [t.name, t]),
      )

      const emit = (ev: AgentChatSessionEvent) => {
        for (const l of listeners) l(ev)
      }

      const callTool = async (toolName: string, args: Record<string, unknown>, toolCallId?: string) => {
        const id = toolCallId ?? `tc-${++seq}`
        if (sessionOptions.beforeToolCall) {
          const decision = await sessionOptions.beforeToolCall({ toolCallId: id, toolName, input: args })
          if (decision?.block) {
            return { text: decision.reason ?? 'Blocked', blocked: true, isError: true }
          }
        }
        const tool = toolMap.get(toolName)
        if (!tool) throw new Error(`Unknown tool ${toolName}`)
        const res = await tool.execute(args, currentAbort?.signal, id)
        return { text: res.text, isError: res.isError, details: res.details }
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return path.join(sessionOptions.cwd, 'chat-history.jsonl')
        },
        get reasoningEffort() {
          return 'medium' as const
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        setPersonaPrompt(next) {
          personaPrompt = next
        },
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async steer() {},
        async prompt(message) {
          streaming = true
          const controller = new AbortController()
          currentAbort = controller
          promptHistory.push({ botId, message, personaPrompt })
          try {
            const outcome =
              (await options.onPrompt({
                botId,
                message,
                personaPrompt,
                sessionOptions,
                emit,
                callTool,
                signal: controller.signal,
              })) ?? (controller.signal.aborted ? 'aborted' : 'completed')
            if (!controller.signal.aborted && sessionOptions.beforeSettle) {
              const cont = await sessionOptions.beforeSettle({ outcome })
              if (cont) {
                await options.onPrompt({
                  botId,
                  message: cont.continueMessage,
                  personaPrompt,
                  sessionOptions,
                  emit,
                  callTool,
                  signal: controller.signal,
                })
              }
            }
            streaming = false
            emit({ type: 'settled', aborted: controller.signal.aborted })
          } catch (err) {
            streaming = false
            emit({ type: 'notice', tone: 'error', text: err instanceof Error ? err.message : String(err) })
            emit({ type: 'settled', aborted: controller.signal.aborted })
          } finally {
            if (currentAbort === controller) currentAbort = null
          }
        },
        async abort() {
          abortedBotIds.push(botId)
          currentAbort?.abort()
        },
        dispose() {
          currentAbort?.abort()
          listeners.clear()
        },
      }
      return handle
    },
  }

  return { backend, promptHistory, abortedBotIds }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function makeFakeCliAgentRecord(overrides: Partial<CliAgentRecord> = {}): CliAgentRecord {
  return {
    id: 'cli-agent-1',
    harnessId: 'claude',
    repoPath: '/Users/alice/secret-repo',
    worktreePath: '/Users/alice/secret-repo.worktrees/feat',
    cwd: '/Users/alice/secret-repo.worktrees/feat',
    branch: 'feat',
    task: 'Implement feature',
    sessionName: 'Repo Worker',
    harnessSessionId: 'sess-1',
    status: 'working',
    activity: 'editing',
    exitCode: null,
    exitReason: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    endedAt: null,
    lastSeq: 1,
    messageCount: 1,
    lastMessageAt: null,
    config: null,
    ...overrides,
  }
}

describe('botsDb schema v28: durable bot_wait_tasks migration, idempotency, retention & cascade', () => {
  it('migrates a real v27 bots.sqlite to v28 preserving existing data and enforces constraints & retention', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a genuine v27 database first.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 27) })
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, about, greeted, unread)
       VALUES (?, ?, NULL, ?, ?, ?, 0, 0)`,
    ).run('bot-a', 'Alpha', 1000, 1000, 'Alpha bot')
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, about, greeted, unread)
       VALUES (?, ?, NULL, ?, ?, ?, 0, 0)`,
    ).run('bot-b', 'Beta', 1000, 1000, 'Beta bot')
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(BOTS_SCHEMA_VERSION).toBe(29)
    expect(db.getSchemaVersion()).toBe(29)
    expect(db.getBot('bot-a')?.name).toBe('Alpha')

    // Atomic create + inbox idempotency
    const created1 = db.createWaitTask({
      id: 'wait-1',
      ownerBotId: 'bot-a',
      kind: 'direct_wait',
      targetBotId: 'bot-b',
      targetBotName: 'Beta',
      targetInboxId: 'inbox-1',
      summary: 'Check PR',
      status: 'queued',
      createdAt: 2000,
    })
    expect(created1.created).toBe(true)
    const dupByInbox = db.createWaitTask({
      id: 'wait-1-dup',
      ownerBotId: 'bot-a',
      kind: 'direct_wait',
      targetBotId: 'bot-b',
      targetBotName: 'Beta',
      targetInboxId: 'inbox-1',
      summary: 'Check PR duplicate',
      status: 'queued',
      createdAt: 2001,
    })
    expect(dupByInbox.created).toBe(false)
    expect(dupByInbox.record.id).toBe('wait-1')

    // Atomic completion is idempotent and cannot be reopened or overwritten by late failure/cancel.
    const comp1 = db.completeWaitTask('wait-1', { outcome: 'replied', finishedAt: 3000 })
    expect(comp1.transitioned).toBe(true)
    expect(comp1.record?.status).toBe('completed')
    const comp2 = db.completeWaitTask('wait-1', { outcome: 'no_response', finishedAt: 4000 })
    expect(comp2.transitioned).toBe(false)
    expect(comp2.record?.outcome).toBe('replied')
    const lateFail = db.failWaitTask('wait-1', { reason: 'late error', finishedAt: 5000 })
    expect(lateFail.transitioned).toBe(false)
    expect(lateFail.record?.status).toBe('completed')
    const lateCancel = db.cancelWaitTask('wait-1', { cancelledBy: 'user', finishedAt: 6000 })
    expect(lateCancel.transitioned).toBe(false)
    expect(lateCancel.record?.status).toBe('completed')

    // Retention pruning: removes old (>7d) and excess (>maxPerBot) terminal rows, never active rows.
    const active = db.createWaitTask({
      id: 'wait-active',
      ownerBotId: 'bot-a',
      kind: 'direct_wait',
      targetBotId: 'bot-b',
      targetBotName: 'Beta',
      summary: 'Active wait',
      status: 'waiting',
      createdAt: 1000,
    })
    expect(active.created).toBe(true)

    const nowMs = 100 * 24 * 60 * 60 * 1000
    for (let i = 0; i < 6; i++) {
      const id = `term-${i}`
      db.createWaitTask({
        id,
        ownerBotId: 'bot-a',
        kind: 'direct_wait',
        targetBotId: 'bot-b',
        targetBotName: 'Beta',
        summary: `Terminal ${i}`,
        status: 'queued',
        createdAt: nowMs - 10_000 + i * 100,
      })
      db.completeWaitTask(id, { outcome: 'replied', finishedAt: nowMs - 5_000 + i * 100 })
    }
    const pruned = db.pruneTerminalWaitTasks({ ownerBotId: 'bot-a', maxPerBot: 3, maxAgeMs: 7 * 24 * 60 * 60 * 1000, now: nowMs })
    expect(pruned).toBeGreaterThanOrEqual(4) // wait-1 (old) + 3 excess recent terminal rows
    const remaining = db.listWaitTasksForOwner('bot-a')
    expect(remaining.some((r) => r.id === 'wait-active')).toBe(true)
    expect(remaining.filter((r) => r.status === 'completed')).toHaveLength(3)

    // Cascade deletion removes owned wait rows without orphans.
    db.deleteBot('bot-a')
    expect(db.getWaitTask('wait-active')).toBeNull()
    expect(db.listWaitTasksForOwner('bot-a')).toHaveLength(0)
  })
})

describe('Direct wait and channel mention wait end-to-end lifecycle in BotsService', () => {
  it('creates direct wait on message_bot, links sourceMessageId, completes on reply or noResponse, and creates no task on rejection', async () => {
    const dir = await makeTempDir()
    let releaseTarget!: () => void
    let targetStartedResolve!: () => void
    const targetStarted = new Promise<void>((r) => {
      targetStartedResolve = r
    })
    const targetGate = new Promise<void>((r) => {
      releaseTarget = r
    })

    let mode = 'reply' as 'reply' | 'noResponse'

    let senderId = ''
    let targetId = ''

    const { backend, promptHistory } = createControlledBackend({
      async onPrompt({ botId, message, callTool }) {
        if (botId === senderId) {
          if (message.includes('BAD_SEND')) {
            const bad = await callTool('message_bot', { botId: 'nonexistent-bot', text: 'nope' })
            expect(bad.isError).toBe(true)
            return
          }
          if (message.includes('SELF_SEND')) {
            const self = await callTool('message_bot', { botId: senderId, text: 'self' })
            expect(self.isError).toBe(true)
            return
          }
          if (message.includes('DO_SEND')) {
            const res = await callTool('message_bot', { botId: targetId, text: 'Please inspect logs' })
            expect(res.isError).toBeFalsy()
          }
          return
        }
        if (botId === targetId) {
          targetStartedResolve()
          await targetGate
          if (mode === 'noResponse') {
            await callTool('respond_to_message', { noResponse: true })
          } else {
            await callTool('respond_to_message', { text: 'Logs look clean.' })
          }
        }
      },
    })

    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      emitEvent: () => {},
      emitTasksEvent: () => {},
      initialSettings: { defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id } } as never,
    })
    closeables.push(() => bots.shutdown())
    await bots.ready

    senderId = (await bots.api.create({ name: 'Sender', about: 'Sends tasks' })).id
    targetId = (await bots.api.create({ name: 'Target', about: 'Runs tasks' })).id

    // Rejected sends must create ZERO wait tasks.
    await bots.api.prompt(senderId, 'BAD_SEND')
    await waitFor(() => !(bots.getLiveTargetState(senderId)?.busy))
    await bots.api.prompt(senderId, 'SELF_SEND')
    await waitFor(() => !(bots.getLiveTargetState(senderId)?.busy))
    expect(bots.getDb()!.listWaitTasksForOwner(senderId)).toHaveLength(0)

    // Accepted send creates durable direct_wait linked to outgoing message #180.
    const anchorBefore = bots.getDb()!.getBot(senderId)?.idleCompactionAnchorAt
    await bots.api.prompt(senderId, 'DO_SEND')
    await targetStarted
    await waitFor(() => Boolean(bots.getDb()!.listWaitTasksForOwner(senderId, { activeOnly: true })[0]?.sourceMessageId))

    const activeWaits = bots.getDb()!.listWaitTasksForOwner(senderId, { activeOnly: true })
    expect(activeWaits).toHaveLength(1)
    expect(activeWaits[0].kind).toBe('direct_wait')
    expect(activeWaits[0].targetBotId).toBe(targetId)
    expect(activeWaits[0].sourceMessageId).toBeTruthy()
    expect(activeWaits[0].status).toBe('running')

    // FR-4: internal waitTaskId must NEVER appear in target's model-visible prompt text.
    const targetPrompt = promptHistory.find((p) => p.botId === targetId)
    expect(targetPrompt).toBeDefined()
    expect(targetPrompt!.message).not.toContain(activeWaits[0].id)
    expect(targetPrompt!.message).not.toContain('waitTaskId')

    // BotSummary exposes waiting indicator while sender is idle!
    const listInfo = await bots.api.list()
    const senderSummary = listInfo.bots.find((b) => b.id === senderId)
    expect(senderSummary?.activeTasks?.activeCount).toBe(1)

    // Release target to call respond_to_message({ text }) -> sender's wait task completes with outcome 'replied',
    // and target's reply creates NO reciprocal wait task (issue #194 FR-3).
    releaseTarget()
    await waitFor(() => bots.getDb()!.getWaitTask(activeWaits[0].id)?.status === 'completed')
    const completed = bots.getDb()!.getWaitTask(activeWaits[0].id)!
    expect(completed.outcome).toBe('replied')

    // Target's reply must NOT create a reciprocal wait task for target, and sender's silent reply turn must fail zero wait tasks.
    await waitFor(() => !(bots.getLiveTargetState(senderId)?.busy) && !(bots.getLiveTargetState(targetId)?.busy))
    const targetWaits = bots.getDb()!.listWaitTasksForOwner(targetId)
    expect(targetWaits).toHaveLength(0)
    expect(bots.getDb()!.listWaitTasksForOwner(senderId).every((w) => w.status === 'completed')).toBe(true)
    expect(anchorBefore === null || typeof anchorBefore === 'number').toBe(true)
  })

  it('closes direct_wait with outcome no_response on respond_to_message({ noResponse: true }) and creates no outgoing wait', async () => {
    const dir = await makeTempDir()
    let bot1Id = ''
    let bot2Id = ''
    const { backend } = createControlledBackend({
      async onPrompt({ botId, callTool }) {
        if (botId === bot1Id) {
          await callTool('message_bot', { botId: bot2Id, text: 'FYI update' })
        } else if (botId === bot2Id) {
          await callTool('respond_to_message', { noResponse: true })
        }
      },
    })
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      emitEvent: () => {},
      emitTasksEvent: () => {},
      initialSettings: { defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id } } as never,
    })
    closeables.push(() => bots.shutdown())
    await bots.ready

    bot1Id = (await bots.api.create({ name: 'One', about: '' })).id
    bot2Id = (await bots.api.create({ name: 'Two', about: '' })).id

    await bots.api.prompt(bot1Id, 'Send FYI')
    await waitFor(() => {
      const waits = bots.getDb()!.listWaitTasksForOwner(bot1Id)
      return waits.length === 1 && waits[0].status === 'completed'
    })
    const wait1 = bots.getDb()!.listWaitTasksForOwner(bot1Id)[0]
    expect(wait1.outcome).toBe('no_response')
    // Bot-2 called noResponse -> ZERO outgoing wait tasks created for bot-2!
    expect(bots.getDb()!.listWaitTasksForOwner(bot2Id)).toHaveLength(0)
  })

  it('correlates multiple queued channel mention waits accurately to their specific turns and settles cleanly', async () => {
    const dir = await makeTempDir()
    let subTurnCount = 0
    let ownerId = ''
    let subId = ''
    let releaseFirstSubTurn!: () => void
    const firstSubGate = new Promise<void>((r) => {
      releaseFirstSubTurn = r
    })
    let firstSubStartedResolve!: () => void
    const firstSubStarted = new Promise<void>((r) => {
      firstSubStartedResolve = r
    })

    const { backend } = createControlledBackend({
      async onPrompt({ botId, message, callTool }) {
        if (botId === ownerId) {
          if (message.includes('POST_TWO')) {
            const r1 = await callTool('post_channel_message', { mention: '@Worker', text: 'First channel task' })
            const r2 = await callTool('post_channel_message', { mention: '@Worker', text: 'Second channel task' })
            expect(r1.isError).toBeFalsy()
            expect(r2.isError).toBeFalsy()
          } else if (message.includes('POST_INVALID')) {
            const bad = await callTool('post_channel_message', { mention: '@Nobody', text: 'Invalid' })
            expect(bad.isError).toBe(true)
          }
          return
        }
        if (botId === subId) {
          subTurnCount++
          if (subTurnCount === 1) {
            firstSubStartedResolve()
            await firstSubGate
            return
          }
          if (subTurnCount === 2) {
            throw new Error('Second channel run failed')
          }
        }
      },
    })

    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      emitEvent: () => {},
      emitTasksEvent: () => {},
      initialSettings: { defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id } } as never,
    })
    closeables.push(() => bots.shutdown())
    await bots.ready

    ownerId = (await bots.api.create({ name: 'Owner', about: '' })).id
    subId = (await bots.api.create({ name: 'Worker', parentBotId: ownerId, about: '' })).id

    await bots.api.prompt(ownerId, 'POST_INVALID')
    await waitFor(() => !(bots.getLiveTargetState(ownerId)?.busy))
    expect(bots.getDb()!.listWaitTasksForOwner(ownerId)).toHaveLength(0)

    await bots.api.prompt(ownerId, 'POST_TWO')
    await firstSubStarted

    // Wait until both channel_wait records exist: first running, second queued!
    await waitFor(() => bots.getDb()!.listWaitTasksForOwner(ownerId).length === 2)
    const waitsBefore = bots.getDb()!.listWaitTasksForOwner(ownerId).sort((a, b) => (a.channelSeq ?? 0) - (b.channelSeq ?? 0))
    expect(waitsBefore[0].kind).toBe('channel_wait')
    expect(waitsBefore[1].kind).toBe('channel_wait')
    expect(waitsBefore[0].channelSeq).not.toBe(waitsBefore[1].channelSeq)
    expect(waitsBefore[0].status).toBe('running')
    expect(waitsBefore[1].status).toBe('queued')

    // Release first turn: first completes ('settled'), second runs and fails ('target_error')!
    releaseFirstSubTurn()
    await waitFor(() => {
      const a = bots.getDb()!.getWaitTask(waitsBefore[0].id)
      const b = bots.getDb()!.getWaitTask(waitsBefore[1].id)
      return a?.status === 'completed' && b?.status === 'failed'
    })
    expect(bots.getDb()!.getWaitTask(waitsBefore[0].id)?.outcome).toBe('settled')
    expect(bots.getDb()!.getWaitTask(waitsBefore[1].id)?.failureReason).toContain('Second channel run failed')
  })

  it('precision-scoped cancel aborts ONLY matching target turn and leaves unrelated target turns and queued prompts untouched', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let workerId = ''
    let releaseTarget!: () => void
    const targetGate = new Promise<void>((r) => {
      releaseTarget = r
    })
    let targetStartedResolve!: () => void
    const targetStarted = new Promise<void>((r) => {
      targetStartedResolve = r
    })
    let unrelatedCompleted = false

    const { backend, abortedBotIds } = createControlledBackend({
      async onPrompt({ botId, message, callTool, signal }) {
        if (botId === ownerId) {
          await callTool('message_bot', { botId: workerId, text: 'Long delegated task' })
          return
        }
        if (botId === workerId) {
          if (message.includes('UNRELATED_USER_PROMPT')) {
            targetStartedResolve()
            await targetGate
            if (!signal.aborted) unrelatedCompleted = true
            return
          }
          if (message.includes('Long delegated task')) {
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
          }
        }
      },
    })

    const events = createEventBus()
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      eventBus: events,
      initialSettings: { defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id } } as never,
    })
    const tasksService = createBotTasksService({
      getBotsDb: () => bots.getDb(),
      getLiveTargetState: (id) => bots.getLiveTargetState(id),
      isInboxItemQueued: (id) => bots.isInboxItemQueued(id),
      cancelWaitTarget: (inp) => bots.cancelWaitTarget(inp),
      eventBus: events,
    })
    closeables.push(async () => {
      tasksService.shutdown()
      await bots.shutdown()
    })
    await bots.ready

    ownerId = (await bots.api.create({ name: 'Owner P', about: '' })).id
    workerId = (await bots.api.create({ name: 'Worker P', parentBotId: ownerId, about: '' })).id

    // 1. Start an UNRELATED user turn on worker first.
    await bots.api.prompt(workerId, 'UNRELATED_USER_PROMPT')
    await targetStarted

    // 2. While worker is busy with the unrelated turn, owner sends a delegated message (queued in worker's inbox).
    await bots.api.prompt(ownerId, 'Delegate now')
    await waitFor(() => bots.getDb()!.listWaitTasksForOwner(ownerId).length === 1)
    const queuedWait = bots.getDb()!.listWaitTasksForOwner(ownerId)[0]
    expect(queuedWait.status).toBe('queued')

    // 3. Cancel the queued wait task: must remove the queued inbox item AND must NOT abort worker's unrelated turn!
    const cancelRes = await tasksService.cancelTask({
      botId: ownerId,
      taskId: formatBotTaskId('wait', queuedWait.id),
      actor: { kind: 'user' },
    })
    expect(cancelRes.ok).toBe(true)
    expect(cancelRes.outcome).toBe('cancelled')
    expect(cancelRes.effect?.inboxRemoved).toBe(true)
    expect(cancelRes.effect?.targetTurnAborted).toBe(false)
    expect(cancelRes.effect?.targetTurnSkippedReason).toBe('target_running_unrelated_turn')
    expect(abortedBotIds).not.toContain(workerId)

    // Release unrelated turn and confirm it finishes normally!
    releaseTarget()
    await waitFor(() => unrelatedCompleted)
    expect(unrelatedCompleted).toBe(true)

    // Calling cancel again is idempotent (already_terminal, no side effects).
    const repeatCancel = await tasksService.cancelTask({
      botId: ownerId,
      taskId: formatBotTaskId('wait', queuedWait.id),
      actor: { kind: 'user' },
    })
    expect(repeatCancel.ok).toBe(true)
    expect(repeatCancel.outcome).toBe('already_terminal')
  })

  it('aborts ONLY the matching active target turn on cancel while allowing unrelated queued target prompts to run afterwards', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let workerId = ''
    let delegatedStartedResolve!: () => void
    const delegatedStarted = new Promise<void>((r) => {
      delegatedStartedResolve = r
    })
    let followUpRan = false

    const { backend } = createControlledBackend({
      async onPrompt({ botId, message, callTool, signal }) {
        if (botId === ownerId) {
          await callTool('message_bot', { botId: workerId, text: 'ABORT_ME_DELEGATION' })
          return
        }
        if (botId === workerId) {
          if (message.includes('ABORT_ME_DELEGATION')) {
            delegatedStartedResolve()
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
            return
          }
          if (message.includes('UNRELATED_QUEUED_FOLLOWUP')) {
            followUpRan = true
          }
        }
      },
    })

    const events = createEventBus()
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      eventBus: events,
      initialSettings: { defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id } } as never,
    })
    const tasksService = createBotTasksService({
      getBotsDb: () => bots.getDb(),
      getLiveTargetState: (id) => bots.getLiveTargetState(id),
      isInboxItemQueued: (id) => bots.isInboxItemQueued(id),
      cancelWaitTarget: (inp) => bots.cancelWaitTarget(inp),
      eventBus: events,
    })
    closeables.push(async () => {
      tasksService.shutdown()
      await bots.shutdown()
    })
    await bots.ready

    ownerId = (await bots.api.create({ name: 'Owner Match', about: '' })).id
    workerId = (await bots.api.create({ name: 'Worker Match', parentBotId: ownerId, about: '' })).id

    // Start matching delegated turn on worker
    await bots.api.prompt(ownerId, 'Start delegation')
    await delegatedStarted

    // Queue an unrelated user prompt on worker behind the delegated turn
    await bots.api.prompt(workerId, 'UNRELATED_QUEUED_FOLLOWUP')

    const activeWait = bots.getDb()!.listWaitTasksForOwner(ownerId, { activeOnly: true })[0]
    expect(activeWait).toBeDefined()
    expect(activeWait.status).toBe('running')

    // Cancel the delegated wait: aborts ONLY the matching active turn, leaving UNRELATED_QUEUED_FOLLOWUP to drain and complete!
    const res = await tasksService.cancelTask({
      botId: ownerId,
      taskId: formatBotTaskId('wait', activeWait.id),
      actor: { kind: 'bot', botId: ownerId },
    })
    expect(res.ok).toBe(true)
    expect(res.outcome).toBe('cancelled')
    expect(res.effect?.targetTurnAborted).toBe(true)

    await waitFor(() => followUpRan)
    expect(followUpRan).toBe(true)
    expect(bots.getDb()!.getWaitTask(activeWait.id)?.status).toBe('cancelled')
  })

  it('fails wait task when its queued target inbox item is manually removed via removeQueued', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let workerId = ''
    let releaseWorker!: () => void
    const workerGate = new Promise<void>((r) => {
      releaseWorker = r
    })
    let workerStartedResolve!: () => void
    const workerStarted = new Promise<void>((r) => {
      workerStartedResolve = r
    })

    const { backend } = createControlledBackend({
      async onPrompt({ botId, message, callTool }) {
        if (botId === ownerId) {
          await callTool('message_bot', { botId: workerId, text: 'Queued delegated work' })
          return
        }
        if (botId === workerId && message.includes('HOLD_WORKER')) {
          workerStartedResolve()
          await workerGate
        }
      },
    })

    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      emitEvent: () => {},
      emitTasksEvent: () => {},
      initialSettings: { defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id } } as never,
    })
    closeables.push(() => bots.shutdown())
    await bots.ready

    ownerId = (await bots.api.create({ name: 'Owner Q', about: '' })).id
    workerId = (await bots.api.create({ name: 'Worker Q', parentBotId: ownerId, about: '' })).id

    await bots.api.prompt(workerId, 'HOLD_WORKER')
    await workerStarted

    await bots.api.prompt(ownerId, 'Send while busy')
    await waitFor(() => bots.getDb()!.listWaitTasksForOwner(ownerId).length === 1)
    const queuedWait = bots.getDb()!.listWaitTasksForOwner(ownerId)[0]
    expect(queuedWait.status).toBe('queued')
    expect(queuedWait.targetInboxId).toBeTruthy()

    await bots.api.removeQueued(workerId, queuedWait.targetInboxId!)
    const after = bots.getDb()!.getWaitTask(queuedWait.id)!
    expect(after.status).toBe('failed')
    expect(after.outcome).toBe('inbox_removed')

    releaseWorker()
  })

  it('handles New conversation (#178), bot deletion cascade (#19), and startup reconciliation (#20) without advancing idle compaction anchor', async () => {
    const dir = await makeTempDir()
    const { backend } = createControlledBackend({
      async onPrompt() {},
    })
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      emitEvent: () => {},
      emitTasksEvent: () => {},
      initialSettings: { defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id } } as never,
    })
    closeables.push(() => bots.shutdown())
    await bots.ready

    const ownerId = (await bots.api.create({ name: 'Owner LC', about: '' })).id
    const subId = (await bots.api.create({ name: 'Sub LC', parentBotId: ownerId, about: '' })).id
    const peerId = (await bots.api.create({ name: 'Peer LC', about: '' })).id

    const store = bots.getDb()!
    // Seed an active wait owned by owner with a sourceMessageId, and an active wait from peer targeting owner.
    store.createWaitTask({
      id: 'w-owned',
      ownerBotId: ownerId,
      kind: 'direct_wait',
      targetBotId: peerId,
      targetBotName: 'Peer LC',
      sourceMessageId: '42',
      summary: 'Owned wait',
      status: 'waiting',
      createdAt: 1000,
    })
    store.createWaitTask({
      id: 'w-incoming',
      ownerBotId: peerId,
      kind: 'direct_wait',
      targetBotId: ownerId,
      targetBotName: 'Owner LC',
      summary: 'Incoming wait',
      status: 'waiting',
      createdAt: 1000,
    })

    // New conversation on owner: cancels w-owned, detaches sourceMessageId, fails w-incoming with target_reset.
    await bots.api.newConversation(ownerId)
    const afterOwned = store.getWaitTask('w-owned')!
    expect(afterOwned.status).toBe('cancelled')
    expect(afterOwned.sourceMessageId).toBeNull()
    const afterIncoming = store.getWaitTask('w-incoming')!
    expect(afterIncoming.status).toBe('failed')
    expect(afterIncoming.outcome).toBe('target_reset')

    // Startup reconciliation: interrupted active wait transitions to failed without touching idleCompactionAnchorAt.
    store.updateBot(peerId, { idleCompactionAnchorAt: 55_555, updatedAt: Date.now() })
    store.createWaitTask({
      id: 'w-stale',
      ownerBotId: peerId,
      kind: 'direct_wait',
      targetBotId: ownerId,
      targetBotName: 'Owner LC',
      summary: 'Stale running wait',
      status: 'running',
      createdAt: 2000,
    })
    const rec = bots.reconcileWaitTasksOnStartup()
    expect(rec.failed).toBe(1)
    expect(store.getWaitTask('w-stale')?.status).toBe('failed')
    expect(store.getWaitTask('w-stale')?.outcome).toBe('interrupted')
    expect(store.getBot(peerId)?.idleCompactionAnchorAt).toBe(55_555)

    // Bot deletion: fails surviving bots' active waits targeting deleted bot (preserving snapshot), cascades owned waits.
    store.createWaitTask({
      id: 'w-to-deleted',
      ownerBotId: peerId,
      kind: 'direct_wait',
      targetBotId: subId,
      targetBotName: 'Sub LC',
      summary: 'Wait on sub',
      status: 'waiting',
      createdAt: 3000,
    })
    store.createWaitTask({
      id: 'w-sub-owned',
      ownerBotId: subId,
      kind: 'direct_wait',
      targetBotId: peerId,
      targetBotName: 'Peer LC',
      summary: 'Sub owned wait',
      status: 'waiting',
      createdAt: 3000,
    })
    await bots.api.delete(ownerId) // root cascade deletes owner AND sub!
    expect(store.getWaitTask('w-sub-owned')).toBeNull()
    expect(store.getWaitTask('w-owned')).toBeNull()
    const failedDel = store.getWaitTask('w-to-deleted')!
    expect(failedDel.status).toBe('failed')
    expect(failedDel.outcome).toBe('target_deleted')
    expect(failedDel.targetBotName).toBe('Sub LC')
  })
})

describe('Unified BotTasksService adapters, deduplication, sanitization, cancellation & authorization tools', () => {
  it('composes all 5 task kinds, deduplicates internal/routine jobs, strips secrets/paths, cancels per kind, and enforces authorization matrix + MCP bridge', async () => {
    const dir = await makeTempDir()
    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    opengitDb.get()
    const events = createEventBus({ sharedDb: opengitDb })
    const queues = createQueuesService({ sharedDb: opengitDb, manual: true })
    const jobs = createJobsService({ sharedDb: opengitDb, manual: true })
    const botsDb = openBotsDb(path.join(dir, 'bots.sqlite'))

    closeables.push(() => {
      botsDb.close()
      jobs.shutdown()
      queues.shutdown()
      events.dispose()
      opengitDb.close()
    })

    const nowMs = 1_700_000_000_000
    const mkBot = (id: string, name: string, parentBotId: string | null = null) =>
      botsDb.insertBot({
        id,
        name,
        parentBotId,
        groupId: null,
        createdAt: nowMs,
        updatedAt: nowMs,
        about: name,
        backend: 'pi',
        cliHarnessId: null,
        cliModel: null,
        cliReasoningEffort: null,
        cliSessionId: null,
        cliLaunchConfig: null,
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        mcpServers: [],
        piSessionFile: null,
        greeted: false,
        lastMessage: null,
        lastMessageAt: null,
        idleCompactionAnchorAt: null,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
      })

    mkBot('owner-a', 'Owner A', null)
    mkBot('sub-a1', 'Sub A1', 'owner-a')
    mkBot('sub-a2', 'Sub A2', 'owner-a')
    mkBot('peer-b', 'Peer B', null)
    mkBot('sub-b1', 'Sub B1', 'peer-b')

    // Register jobs: bot.command (visible), routine.fire (excluded), workflow.advance (internal, excluded)
    jobs.register(BOT_COMMAND_JOB_KIND, {
      label: 'Bot background command',
      handler: async () => ({ status: 'exited', exitCode: 0 }),
      describeTarget: () => 'Owner A · curl -H "Authorization: Bearer ghp_secret123456789012345678901234567890" /Users/alice/private/key.pem',
    })
    jobs.register('routine.fire', {
      label: 'Routine fire',
      handler: async () => ({}),
    })
    jobs.register('workflow.advance', {
      label: 'Workflow slice',
      internal: true,
      handler: async () => ({}),
    })

    const bgJob = jobs.enqueue(
      BOT_COMMAND_JOB_KIND,
      { botId: 'owner-a', command: 'echo /Users/alice/secret', cwd: '/Users/alice/secret' },
      { createdBy: { kind: 'bot', botId: 'owner-a', botName: 'Owner A' } },
    ).job
    jobs.enqueue(
      'routine.fire',
      { routineId: 'r-1' },
      { createdBy: { kind: 'bot', botId: 'owner-a', botName: 'Owner A' } },
    )
    const internalJob = jobs.enqueue(
      'workflow.advance',
      { runId: 'wf-run-internal' },
      { createdBy: { kind: 'bot', botId: 'owner-a', botName: 'Owner A' } },
    ).job

    // Register a CLI agent watch (active)
    const cliAgentRec = makeFakeCliAgentRecord({ id: 'cli-1', sessionName: 'Build Agent' })
    const fakeSnap: CliAgentRuntimeSnapshot = {
      record: cliAgentRec,
      live: true,
      status: 'working',
      lifecycle: 'working',
      startupState: 'ready',
      pendingTurn: true,
      activity: 'waiting',
      liveActivity: 'waiting',
      liveDetail: null,
      hasSeenHook: true,
      latestTurnCompletedSeq: 0,
      resumable: true,
    }
    const stopCliAgentSpy = vi.fn()
    const cliWatches = createCliAgentWatchService({
      sharedDb: opengitDb,
      queues,
      cliAgents: {
        cliAgentsApi: {
          get: async (id: string) => (id === 'cli-1' ? cliAgentRec : null),
          list: async () => [cliAgentRec],
          listEvents: async () => [],
          listMessages: async () => [],
          rename: async () => cliAgentRec,
          delete: async () => true,
        } as never,
        isRecordingEnabled: () => false,
        getSyncStateInfo: () => null,
        syncAgentTranscript: async () => {},
      },
      runtime: {
        getSessionSnapshot: async (id) => (id === 'cli-1' ? fakeSnap : null),
        onSessionChange: () => () => {},
      },
      getBotContext: (id) => ({ botId: id, botName: id, homeDir: dir }),
      deliverWake: async () => ({ status: 'delivered' }),
      now: () => nowMs,
    })
    closeables.push(() => cliWatches.shutdown())
    const watchReg = await cliWatches.registerWatch({
      botId: 'owner-a',
      cliAgentId: 'cli-1',
      until: 'turn_complete',
      timeoutSeconds: 600,
    })
    expect(watchReg.ok && !watchReg.matched).toBe(true)
    const watchId = watchReg.ok && !watchReg.matched ? watchReg.watch.id : ''

    // Register a workflow owned by owner-a with a queued run
    const catalog = new BotToolRegistry()
    const workflows = createWorkflowsService({
      sharedDb: opengitDb,
      queues,
      jobs,
      events,
      toolCatalog: catalog,
      resolveBotContext: (id) => ({ botId: id, botName: id, homeDir: dir }),
    })
    closeables.push(() => workflows.shutdown())
    const wf = await workflows.api.create({
      name: 'Nightly Check',
      description: 'Checks repo health',
      code: 'return { ok: true }',
      permissions: ['opengit-read:*'],
      ownerBotId: 'owner-a',
      runAsBotId: 'owner-a',
      enabled: true,
    })
    const wfRun = await workflows.api.run(wf.id, {}, { runAsBotId: 'owner-a' })

    // Create direct_wait and channel_wait on owner-a, plus a wait owned by sub-a1
    botsDb.createWaitTask({
      id: 'w-direct-a',
      ownerBotId: 'owner-a',
      kind: 'direct_wait',
      targetBotId: 'peer-b',
      targetBotName: 'Peer B',
      summary: 'Review /Users/alice/secret/file.ts token=ghp_123456789012345678901234567890123456',
      status: 'waiting',
      createdAt: nowMs,
    })
    botsDb.createWaitTask({
      id: 'w-channel-a',
      ownerBotId: 'owner-a',
      kind: 'channel_wait',
      targetBotId: 'sub-a1',
      targetBotName: 'Sub A1',
      channelId: 'owner-a',
      channelSeq: 7,
      summary: 'Run tests in channel',
      status: 'queued',
      createdAt: nowMs + 1,
    })
    botsDb.createWaitTask({
      id: 'w-sub-a1',
      ownerBotId: 'sub-a1',
      kind: 'direct_wait',
      targetBotId: 'owner-a',
      targetBotName: 'Owner A',
      summary: 'Sub A1 wait',
      status: 'waiting',
      createdAt: nowMs + 2,
    })

    const tasksService = createBotTasksService({
      getBotsDb: () => botsDb,
      jobs,
      cliAgentWatches: cliWatches,
      cliAgents: {
        cliAgentsApi: {
          get: async (id: string) => (id === 'cli-1' ? cliAgentRec : null),
        } as never,
      },
      cliAgentRuntime: {
        getSessionSnapshot: async (id) => (id === 'cli-1' ? fakeSnap : null),
        onSessionChange: () => () => {},
      },
      workflows,
      eventBus: events,
      now: () => nowMs,
    })
    tasksService.start()
    closeables.push(() => tasksService.shutdown())

    // 1. Unified list includes all 5 kinds and excludes internal workflow.advance & routine.fire!
    const listed = await tasksService.listTasks('owner-a')
    expect(listed.activeCount).toBe(5)
    expect(listed.tasks.map((t) => t.kind).sort()).toEqual([...BOT_TASK_KINDS].sort())
    expect(listed.tasks.some((t) => t.taskId === formatBotTaskId('job', internalJob.id))).toBe(false)

    // 2. Sanitization: zero raw command lines, zero private paths, zero tokens!
    const jobTask = listed.tasks.find((t) => t.kind === 'background_job')!
    expect(jobTask.title).toBe('Background command')
    expect(JSON.stringify(jobTask)).not.toContain('ghp_secret')
    expect(JSON.stringify(jobTask)).not.toContain('/Users/alice')
    expect(JSON.stringify(jobTask)).not.toContain('curl ')

    const directTask = listed.tasks.find((t) => t.kind === 'direct_wait')!
    expect(directTask.title).not.toContain('/Users/alice/secret/file.ts')
    expect(directTask.title).not.toContain('ghp_1234567890')

    const watchTask = listed.tasks.find((t) => t.kind === 'cli_watch')!
    expect(watchTask.status).toBe('waiting_approval') // mapped from liveActivity === 'waiting'
    expect(watchTask.target.name).toBe('Build Agent')
    expect(JSON.stringify(watchTask)).not.toContain('/Users/alice')

    // 3. Cancel CLI watch -> cancels watch ONLY and does NOT stop CLI agent!
    const watchCancel = await tasksService.cancelTask({
      botId: 'owner-a',
      taskId: formatBotTaskId('watch', watchId),
      actor: { kind: 'bot', botId: 'owner-a' },
    })
    expect(watchCancel.ok).toBe(true)
    expect(watchCancel.outcome).toBe('cancelled')
    expect(watchCancel.effect?.cliAgentStillRunning).toBe(true)
    expect(stopCliAgentSpy).not.toHaveBeenCalled()

    // 4. Cancel internal workflow.advance job via job:<id> -> rejected (not_cancellable)!
    const internalCancel = await tasksService.cancelTask({
      botId: 'owner-a',
      taskId: formatBotTaskId('job', internalJob.id),
      actor: { kind: 'bot', botId: 'owner-a' },
    })
    expect(internalCancel.ok).toBe(false)
    expect(internalCancel.code).toBe('not_cancellable')

    // 5. Cancel background_job and workflow_run dispatch to owning primitives
    const jobCancel = await tasksService.cancelTask({
      botId: 'owner-a',
      taskId: formatBotTaskId('job', bgJob.id),
      actor: { kind: 'bot', botId: 'owner-a' },
    })
    expect(jobCancel.ok).toBe(true)
    expect(jobs.get(bgJob.id)?.state).toBe('cancelled')

    const wfCancel = await tasksService.cancelTask({
      botId: 'owner-a',
      taskId: formatBotTaskId('workflow-run', wfRun.id),
      actor: { kind: 'bot', botId: 'owner-a' },
    })
    expect(wfCancel.ok).toBe(true)
    expect(wfCancel.outcome).toBe('cancelled')

    // 6. Tool registry metadata, summaries, validation, and complete authorization matrix!
    registerBotTaskTools(catalog, {
      getService: () => tasksService,
      listBots: () => botsDb.listBots(),
      now: () => nowMs,
    })

    for (const readName of BOT_TASK_READ_TOOL_NAMES) {
      const entry = catalog.get(readName)
      expect(entry?.kind).toBe('custom')
      if (entry?.kind === 'custom') {
        expect(entry.scope).toBe('bot')
        expect(entry.workflowEligible).toBe(false)
        expect(entry.botEligible).toBe(true)
        expect(entry.readOnlySafe).toBe(true)
        expect(entry.mutating).toBe(false)
      }
    }
    for (const mutName of BOT_TASK_MUTATING_TOOL_NAMES) {
      const entry = catalog.get(mutName)
      expect(entry?.kind).toBe('custom')
      if (entry?.kind === 'custom') {
        expect(entry.scope).toBe('bot')
        expect(entry.workflowEligible).toBe(false)
        expect(entry.botEligible).toBe(true)
        expect(entry.readOnlySafe).toBe(false)
        expect(entry.mutating).toBe(true)
      }
    }

    expect(toolSummary('list_tasks', { activeOnly: true, kinds: ['direct_wait'], botId: 'sub-a1' })).toContain('active')
    expect(toolSummary('get_task', { taskId: 'wait:w-direct-a' })).toBe('wait:w-direct-a')
    expect(toolSummary('cancel_task', { taskId: 'wait:w-direct-a', botId: 'sub-a1' })).toContain('wait:w-direct-a')

    const runTool = (callerBotId: string, toolName: string, args: Record<string, unknown>) =>
      catalog.executeTool(toolName, args, {
        botId: callerBotId,
        botName: callerBotId,
        homeDir: dir,
        profileIdentity: { profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' },
        emit: () => {},
      })

    // Self -> allowed
    const selfList = await runTool('owner-a', 'list_tasks', {})
    expect(selfList.isError).toBeFalsy()

    // Owner -> direct sub-bot -> allowed
    const ownerSubList = await runTool('owner-a', 'list_tasks', { botId: 'sub-a1' })
    expect(ownerSubList.isError).toBeFalsy()
    expect(ownerSubList.text).toContain('Sub A1 wait')

    // Owner -> get_task for direct sub-bot by taskId (even without explicit botId) -> allowed
    const ownerSubGet = await runTool('owner-a', 'get_task', { taskId: 'wait:w-sub-a1' })
    expect(ownerSubGet.isError).toBeFalsy()
    expect(ownerSubGet.text).toContain('Sub A1 wait')

    // Sub-bot -> parent -> REJECTED
    const subParentList = await runTool('sub-a1', 'list_tasks', { botId: 'owner-a' })
    expect(subParentList.isError).toBe(true)
    const subParentCancel = await runTool('sub-a1', 'cancel_task', { taskId: 'wait:w-direct-a' })
    expect(subParentCancel.isError).toBe(true)
    expect(botsDb.getWaitTask('w-direct-a')?.status).toBe('waiting') // zero mutation!

    // Sub-bot -> sibling -> REJECTED
    const subSibling = await runTool('sub-a2', 'cancel_task', { taskId: 'wait:w-sub-a1' })
    expect(subSibling.isError).toBe(true)
    expect(botsDb.getWaitTask('w-sub-a1')?.status).toBe('waiting')

    // Peer -> peer & Peer -> foreign sub-bot -> REJECTED
    const peerPeer = await runTool('peer-b', 'list_tasks', { botId: 'owner-a' })
    expect(peerPeer.isError).toBe(true)
    const peerForeignSub = await runTool('peer-b', 'list_tasks', { botId: 'sub-a1' })
    expect(peerForeignSub.isError).toBe(true)
    const ownerForeignSub = await runTool('owner-a', 'list_tasks', { botId: 'sub-b1' })
    expect(ownerForeignSub.isError).toBe(true)

    // Owner -> cancel direct sub-bot task -> ALLOWED
    const ownerCancelSub = await runTool('owner-a', 'cancel_task', { taskId: 'wait:w-sub-a1', botId: 'sub-a1' })
    expect(ownerCancelSub.isError).toBeFalsy()
    expect(botsDb.getWaitTask('w-sub-a1')?.status).toBe('cancelled')

    // Invalid inputs rejected cleanly
    const badTaskId = await runTool('owner-a', 'get_task', { taskId: 'invalid-no-prefix' })
    expect(badTaskId.isError).toBe(true)
    const badKind = await runTool('owner-a', 'list_tasks', { kinds: ['not_a_kind'] })
    expect(badKind.isError).toBe(true)

    // 7. CLI-backed bot MCP bridge exposes list_tasks/get_task/cancel_task identically!
    const mcpBridge = createBotMcpBridgeServer()
    closeables.push(() => mcpBridge.close())
    const binding = await mcpBridge.registerSession({
      botId: 'owner-a',
      getBotName: () => 'Owner A',
      homeDir: dir,
      registry: catalog,
      getProfileIdentity: () => ({ profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' }),
      emit: () => {},
    })
    const mcpListRes = await fetch(binding.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${binding.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const mcpListJson = (await mcpListRes.json()) as { result: { tools: Array<{ name: string }> } }
    const mcpNames = mcpListJson.result.tools.map((t) => t.name)
    expect(mcpNames).toContain('list_tasks')
    expect(mcpNames).toContain('get_task')
    expect(mcpNames).toContain('cancel_task')
  })

  it('reports partial failure cleanly when wait cancellation succeeds but target cleanup fails', async () => {
    const dir = await makeTempDir()
    const botsDb = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => botsDb.close())
    botsDb.insertBot({
      id: 'b1',
      name: 'B1',
      parentBotId: null,
      groupId: null,
      createdAt: 1,
      updatedAt: 1,
      about: '',
      backend: 'pi',
      cliHarnessId: null,
      cliModel: null,
      cliReasoningEffort: null,
      cliSessionId: null,
      cliLaunchConfig: null,
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      mcpServers: [],
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      idleCompactionAnchorAt: null,
      unread: 0,
      pinned: false,
      avatarKind: 'emoji',
      avatarColor: 'blue',
      avatarEmoji: '🤖',
      avatarImageVersion: null,
    })
    botsDb.createWaitTask({
      id: 'w-part',
      ownerBotId: 'b1',
      kind: 'direct_wait',
      targetBotId: 'b2',
      targetBotName: 'B2',
      summary: 'Partial test',
      status: 'running',
      createdAt: 100,
    })
    const svc = createBotTasksService({
      getBotsDb: () => botsDb,
      cancelWaitTarget: async () => {
        throw new Error('Could not reach target /Users/alice/secret')
      },
    })
    const res = await svc.cancelTask({ botId: 'b1', taskId: 'wait:w-part', actor: { kind: 'user' } })
    expect(res.ok).toBe(true)
    expect(res.outcome).toBe('partial')
    expect(res.partialErrors?.[0]).toContain('[path]')
    expect(res.partialErrors?.[0]).not.toContain('/Users/alice/secret')
  })
})

describe('Shared helpers, confirmation copy, and Remote Web REST/SSE sanitization', () => {
  it('parses task IDs, formats waiting tooltips, builds per-kind confirmation copy, and sanitizes Remote Web endpoints + SSE', async () => {
    expect(parseBotTaskId('wait:abc')).toEqual({ source: 'wait', sourceId: 'abc' })
    expect(parseBotTaskId('workflow-run:r-1')).toEqual({ source: 'workflow-run', sourceId: 'r-1' })
    expect(parseBotTaskId('invalid')).toBeNull()
    expect(BOT_TASK_STATUSES).toContain('waiting_approval')

    const sampleTasks: BotTaskSummary[] = [
      {
        taskId: 'wait:w1',
        kind: 'direct_wait',
        status: 'waiting',
        ownerBotId: 'bot-1',
        title: 'Check /Users/alice/repo/README.md',
        target: { kind: 'bot', id: 'bot-2', name: 'Worker' },
        createdAt: 1000,
        updatedAt: 2000,
        startedAt: 1500,
        finishedAt: null,
        cancellable: true,
        nonCancellableReason: null,
        outcome: null,
        error: null,
        cancelledBy: null,
        refs: { sourceId: 'w1', targetBotId: 'bot-2' },
      },
      {
        taskId: 'watch:cw1',
        kind: 'cli_watch',
        status: 'waiting',
        ownerBotId: 'bot-1',
        title: 'Watch claude',
        target: { kind: 'cli_agent', id: 'cli-1', name: 'Claude' },
        createdAt: 1000,
        updatedAt: 2100,
        startedAt: 1000,
        finishedAt: null,
        cancellable: true,
        nonCancellableReason: null,
        outcome: null,
        error: null,
        cancelledBy: null,
        refs: { sourceId: 'cw1', cliAgentId: 'cli-1' },
      },
    ]

    const indicator = buildBotActiveTasksSummary(sampleTasks)
    expect(indicator.activeCount).toBe(2)
    const tip = formatBotActiveTasksTooltip(indicator)
    expect(tip).toContain('Waiting on 2 active tasks')
    expect(tip).toContain('Worker')

    // Confirmation copy explains effect per kind (including CLI watch not stopping CLI agent).
    const cliConfirm = buildCancelTaskConfirmationCopy(sampleTasks[1])
    expect(cliConfirm.note).toContain('keeps running')
    const waitConfirm = buildCancelTaskConfirmationCopy(sampleTasks[0])
    expect(waitConfirm.note).toContain('Unrelated')

    // Sanitization strips paths
    expect(sanitizeBotTaskDisplayText('Error at /Users/alice/secret.txt')).not.toContain('/Users/alice')
    const safeTask = sanitizeBotTaskSummaryForWeb(sampleTasks[0])
    expect(safeTask.title).not.toContain('/Users/alice')
    const safeList = sanitizeBotTasksListForWeb({
      botId: 'bot-1',
      tasks: sampleTasks,
      activeCount: 2,
      totalCount: 2,
      hasMore: false,
      updatedAt: 2200,
    })
    expect(safeList.tasks[0].title).not.toContain('/Users/alice')

    // Remote Web HTTP server tasks routes + SSE bots:tasks
    const dir = await makeTempDir()
    const events = createEventBus()
    const summary: BotSummary = {
      id: 'bot-1',
      name: 'Bot One',
      parentBotId: null,
      groupId: null,
      about: '',
      createdAt: 1,
      updatedAt: 1,
      model: null,
      resolvedModel: TEST_MODEL,
      reasoningEffort: 'medium',
      settings: defaultBotSettings(),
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
      activeTasks: indicator,
    }
    expect(sanitizeBotSummaryForWeb(summary).activeTasks?.topTasks[0].title).not.toContain('/Users/alice')

    const cancelSpy = vi.fn(async (_botId: string, taskId: string) => ({
      ok: true,
      taskId,
      kind: 'direct_wait' as const,
      status: 'cancelled' as const,
      outcome: 'cancelled' as const,
      task: { ...sampleTasks[0], status: 'cancelled' as const, cancellable: false },
      effect: { waitCancelled: true, inboxRemoved: true },
    }))

    const srv = createRemoteWebServer({
      dataDir: () => dir,
      allowEphemeralPort: true,
      eventBus: events,
      initialSettings: { enabled: true, port: 0 },
      bots: {
        list: async () => ({ bots: [summary], groups: [], builtinGroupCollapsed: { pinned: false, ungrouped: false }, models: [TEST_MODEL], defaultModel: TEST_MODEL, defaultReasoningEffort: 'medium' }),
        open: async () => { throw new Error('unused') },
        listTasks: async (botId: string) => ({ botId, tasks: sampleTasks, activeCount: 2, totalCount: 2, hasMore: false, updatedAt: 2200 }),
        getTask: async (botId: string, taskId: string) => (botId === 'bot-1' && taskId === 'wait:w1' ? sampleTasks[0] : null),
        cancelTask: cancelSpy,
      } as never,
    })
    closeables.push(async () => {
      await srv.shutdown()
      events.dispose()
    })
    const { apiKey } = await srv.api.generateApiKey()
    await srv.start()
    const port = srv.getStatus().port
    const baseUrl = `http://${REMOTE_WEB_HOST}:${port}`

    // Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: JSON.stringify({ apiKey }),
    })
    expect(loginRes.status).toBe(200)
    const cookieHeader = loginRes.headers.get('set-cookie')!.split(';')[0]
    expect(cookieHeader).toContain(REMOTE_WEB_COOKIE_NAME)

    // GET /api/bots/bot-1/tasks
    const getRes = await fetch(`${baseUrl}/api/bots/bot-1/tasks`, {
      headers: { Cookie: cookieHeader },
    })
    expect(getRes.status).toBe(200)
    const getBody = (await getRes.json()) as { tasks: BotTaskSummary[]; activeCount: number }
    expect(getBody.activeCount).toBe(2)
    expect(getBody.tasks[0].title).not.toContain('/Users/alice')

    // 405 on unsupported method
    const putRes = await fetch(`${baseUrl}/api/bots/bot-1/tasks`, {
      method: 'PUT',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: '{}',
    })
    expect(putRes.status).toBe(405)

    // 404 on cross-bot task lookup
    const crossRes = await fetch(`${baseUrl}/api/bots/other-bot/tasks/wait%3Aw1`, {
      headers: { Cookie: cookieHeader },
    })
    expect(crossRes.status).toBe(404)

    // POST /api/bots/bot-1/tasks/wait:w1/cancel
    const postCancel = await fetch(`${baseUrl}/api/bots/bot-1/tasks/wait%3Aw1/cancel`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: '{}',
    })
    expect(postCancel.status).toBe(200)
    expect(cancelSpy).toHaveBeenCalledWith('bot-1', 'wait:w1')

    // SSE bots:tasks event broadcast is received and path-sanitized
    const sseReceived = new Promise<string>((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/events`,
        { headers: { Cookie: cookieHeader } },
        (res) => {
          let buf = ''
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8')
            if (buf.includes('event: bots:tasks')) {
              req.destroy()
              resolve(buf)
            }
          })
          setTimeout(() => {
            events.publish('bot.tasks', {
              botId: 'bot-1',
              activeSummary: indicator,
              reason: 'test',
              at: 3000,
            })
          }, 30)
        },
      )
      req.on('error', reject)
    })
    const sseChunk = await sseReceived
    expect(sseChunk).toContain('event: bots:tasks')
    expect(sseChunk).not.toContain('/Users/alice')
  })
})

describe('Reviewer round 1 regression tests: claim-vs-cancel race, startup channel_wait correlation, detach broadcast, and multi-owner workflow-run tools', () => {
  it('skips dispatching a direct_wait turn if cancelled while its target bot.inbox item is already claimed', async () => {
    const dir = await makeTempDir()
    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    opengitDb.get()
    closeables.push(() => opengitDb.close())
    const events = createEventBus({ sharedDb: opengitDb })
    closeables.push(() => events.dispose())
    const queues = createQueuesService({ sharedDb: opengitDb })
    closeables.push(() => queues.shutdown())
    const catalog = new BotToolRegistry()

    let senderId = ''
    let targetId = ''
    let targetPrepareEnteredResolve!: () => void
    const targetPrepareEntered = new Promise<void>((r) => {
      targetPrepareEnteredResolve = r
    })
    let releaseTargetPrepare!: () => void
    const targetPrepareGate = new Promise<void>((r) => {
      releaseTargetPrepare = r
    })
    const targetPromptCalls: string[] = []

    const sampleFile = path.join(dir, 'pixel.png')
    await fs.writeFile(
      sampleFile,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    )

    const { backend: baseBackend } = createControlledBackend({
      onPrompt: async ({ botId, message, callTool }) => {
        if (botId === senderId && message.includes('SEND_CLAIM_RACE')) {
          const res = await callTool('message_bot', {
            botId: targetId,
            text: 'Run work that gets cancelled while claimed',
            attachments: [{ path: sampleFile, store: true }],
          })
          expect(res.isError).toBeFalsy()
          return
        }
        if (botId === targetId) {
          targetPromptCalls.push(message)
          await callTool('respond_to_message', { text: 'Should never run!' })
        }
      },
    })

    // Wrap backend.createChatSession to pause target's `prepareAttachments` AFTER inbox claim, BEFORE `dispatchBotPrompt`.
    const wrappedBackend: AiBackend = {
      ...baseBackend,
      async createChatSession(sessionOptions) {
        const handle = await baseBackend.createChatSession(sessionOptions)
        if (sessionOptions.sessionId === targetId) {
          return {
            ...handle,
            async prepareAttachments(attachments) {
              targetPrepareEnteredResolve()
              await targetPrepareGate
              return handle.prepareAttachments(attachments)
            },
          }
        }
        return handle
      },
    }

    let tasksSvcRef: ReturnType<typeof createBotTasksService> | null = null
    const bots = createBotsApi({
      backend: wrappedBackend,
      dataDir: () => dir,
      eventBus: events,
      queues,
      toolCatalog: catalog,
      emitEvent: () => {},
      emitTasksEvent: () => {},
      initialSettings: { defaultModel: { provider: TEST_MODEL.provider, id: TEST_MODEL.id } } as never,
      getTasksService: () => tasksSvcRef,
    })
    await bots.ready
    closeables.push(() => {
      releaseTargetPrepare()
      return bots.shutdown()
    })

    const tasksSvc = createBotTasksService({
      getBotsDb: () => bots.getDb(),
      getLiveTargetState: (id) => bots.getLiveTargetState(id),
      isInboxItemQueued: (id) => bots.isInboxItemQueued(id),
      cancelWaitTarget: (input) => bots.cancelWaitTarget(input),
      eventBus: events,
    })
    tasksSvcRef = tasksSvc
    tasksSvc.start()
    closeables.push(() => tasksSvc.shutdown())

    const sender = await bots.api.create({ name: 'Race Sender', about: 'Sender' })
    const target = await bots.api.create({ name: 'Race Target', about: 'Target', parentBotId: sender.id })
    senderId = sender.id
    targetId = target.id

    // Trigger direct send; target's inbox item gets claimed and pauses inside prepareAttachments
    await bots.api.prompt(senderId, 'SEND_CLAIM_RACE')
    await targetPrepareEntered

    const store = bots.getDb()!
    const waits = store.listWaitTasksForOwner(senderId)
    expect(waits).toHaveLength(1)
    const wait = waits[0]!
    expect(wait.targetInboxId).toBeTruthy()
    // Confirm inbox message is currently claimed (not queued)
    const claimedRow = queues.getCore()!.getMessage(wait.targetInboxId!)
    expect(claimedRow?.state).toBe('claimed')

    // Cancel the wait task while its inbox item is in `claimed` state
    const cancelRes = await tasksSvc.cancelTask({
      botId: senderId,
      taskId: `wait:${wait.id}`,
      actor: { kind: 'user' },
    })
    expect(cancelRes.ok).toBe(true)
    expect(cancelRes.status).toBe('cancelled')

    // Release prepareAttachments; dispatch must see the wait task is already terminal and skip dispatchBotPrompt!
    releaseTargetPrepare()
    await expect.poll(() => queues.getCore()!.getMessage(wait.targetInboxId!)?.state, { timeout: 3000 }).toBe('acked')
    await new Promise((r) => setTimeout(r, 80))

    expect(targetPromptCalls).toHaveLength(0)
    expect(store.getWaitTask(wait.id)?.status).toBe('cancelled')
  })

  it('reconcileWaitTasksOnStartup does not falsely complete an unstarted channel_wait from an unrelated bot.turn.settled event', async () => {
    const dir = await makeTempDir()
    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    opengitDb.get()
    closeables.push(() => opengitDb.close())
    const events = createEventBus({ sharedDb: opengitDb })
    closeables.push(() => events.dispose())
    const queues = createQueuesService({ sharedDb: opengitDb, manual: true })
    closeables.push(() => queues.shutdown())
    const catalog = new BotToolRegistry()

    const { backend } = createControlledBackend({ onPrompt: async () => {} })
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      eventBus: events,
      queues,
      toolCatalog: catalog,
    })
    await bots.ready
    closeables.push(() => bots.shutdown())

    const owner = await bots.api.create({ name: 'Channel Owner', about: 'Owner' })
    const sub = await bots.api.create({ name: 'Channel Sub', about: 'Sub', parentBotId: owner.id })
    const store = bots.getDb()!

    // Persist a channel mention event at seq N, then an UNRELATED bot.turn.settled by the same sub-bot at seq N+1
    const mentionEv = store.appendChannelEvent({
      channelId: owner.id,
      type: 'message.posted',
      actorBotId: owner.id,
      payload: {
        senderBotId: owner.id,
        recipientBotId: sub.id,
        text: '@Channel Sub task 2',
        mentions: [{ botId: sub.id, nameAtSend: sub.name }],
        senderNameAtSend: owner.name,
      },
      at: 2_000,
    })
    store.appendChannelEvent({
      channelId: owner.id,
      type: 'bot.turn.settled',
      actorBotId: sub.id,
      payload: {
        botId: sub.id,
        parentBotId: owner.id,
        status: 'completed',
        summary: 'Finished unrelated earlier turn',
        sourceTurnId: 'unrelated-turn-99',
        botNameAtSend: sub.name,
      },
      at: 2_100,
    })

    // Create an unstarted channel_wait (targetTurnId = null) whose inbox item is missing after restart
    store.createWaitTask({
      id: 'cw-unstarted-1',
      ownerBotId: owner.id,
      kind: 'channel_wait',
      targetBotId: sub.id,
      targetBotName: sub.name,
      channelId: owner.id,
      channelSeq: mentionEv.seq,
      targetInboxId: 'missing-inbox-id',
      targetTurnId: null,
      summary: 'Waiting on Channel Sub in channel',
      status: 'queued',
      createdAt: 2_000,
    })

    const rec = bots.reconcileWaitTasksOnStartup()
    expect(rec.failed).toBe(1)
    expect(rec.completed).toBe(0)
    const updated = store.getWaitTask('cw-unstarted-1')!
    expect(updated.status).toBe('failed')
    expect(updated.outcome).toBe('interrupted')
  })

  it('broadcasts conversation_cleared when New conversation detaches terminal wait sourceMessageId links, and resolves multi-owner workflow runs in get_task/cancel_task without explicit botId', async () => {
    const dir = await makeTempDir()
    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    opengitDb.get()
    closeables.push(() => opengitDb.close())
    const events = createEventBus({ sharedDb: opengitDb })
    closeables.push(() => events.dispose())
    const queues = createQueuesService({ sharedDb: opengitDb, manual: true })
    closeables.push(() => queues.shutdown())
    const jobs = createJobsService({ sharedDb: opengitDb, manual: true })
    closeables.push(() => jobs.shutdown())
    const catalog = new BotToolRegistry()

    let tasksSvcRef: ReturnType<typeof createBotTasksService> | null = null
    const { backend } = createControlledBackend({ onPrompt: async () => {} })
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      eventBus: events,
      queues,
      toolCatalog: catalog,
      getTasksService: () => tasksSvcRef,
    })
    await bots.ready
    closeables.push(() => bots.shutdown())

    const workflows = createWorkflowsService({
      sharedDb: opengitDb,
      queues,
      jobs,
      events,
      toolCatalog: catalog,
      resolveBotContext: (id) => bots.getBotContext(id),
    })
    closeables.push(() => workflows.shutdown())

    const tasksSvc = createBotTasksService({
      getBotsDb: () => bots.getDb(),
      getLiveTargetState: (id) => bots.getLiveTargetState(id),
      isInboxItemQueued: (id) => bots.isInboxItemQueued(id),
      cancelWaitTarget: (input) => bots.cancelWaitTarget(input),
      jobs,
      workflows,
      eventBus: events,
    })
    tasksSvcRef = tasksSvc
    tasksSvc.start()
    closeables.push(() => tasksSvc.shutdown())

    registerBotTaskTools(catalog, {
      getService: () => tasksSvc,
      listBots: () => bots.getDb()?.listBots() ?? [],
    })

    const botA = await bots.api.create({ name: 'Bot Alpha', about: 'Alpha' })
    const botB = await bots.api.create({ name: 'Bot Beta', about: 'Beta' })
    const botC = await bots.api.create({ name: 'Bot Gamma', about: 'Gamma' })
    const store = bots.getDb()!

    // 1. Terminal wait task with sourceMessageId only (NO active waits) -> New conversation must detach & broadcast!
    const msgId = store.insertMessage(botA.id, { kind: 'user', text: 'hi' }, 1_000)
    store.createWaitTask({
      id: 'w-term-detach',
      ownerBotId: botA.id,
      kind: 'direct_wait',
      targetBotId: botB.id,
      targetBotName: botB.name,
      sourceMessageId: String(msgId),
      summary: 'Old completed wait',
      status: 'waiting',
      createdAt: 1_000,
    })
    store.completeWaitTask('w-term-detach', { outcome: 'replied', finishedAt: 1_100 })

    const taskBroadcasts: Array<{ botId: string; reason: string }> = []
    const unsub = events.subscribe('bot.tasks', (ev) => {
      const p = ev as unknown as { botId: string; reason: string }
      taskBroadcasts.push({ botId: p.botId, reason: p.reason })
    })
    closeables.push(unsub)

    await bots.api.newConversation(botA.id)
    expect(store.getWaitTask('w-term-detach')?.sourceMessageId).toBeNull()
    expect(taskBroadcasts.some((b) => b.botId === botA.id && b.reason === 'conversation_cleared')).toBe(true)

    // 2. Historical workflow run where ownerBotId = botA.id and runAsBotId = botB.id (legacy cross-bot attribution):
    // botB sees the run in its list_tasks AND can inspect/cancel it via get_task/cancel_task WITHOUT explicit botId!
    const wf = await workflows.api.create({
      name: 'Legacy Cross-Attributed Flow',
      description: 'Owned by A, run as B',
      code: 'await ctx.sleep(60000); return { ok: true }',
      ownerBotId: botA.id,
      runAsBotId: botA.id,
      enabled: true,
    })
    const runDetail = await workflows.api.run(wf.id, {}, { runAsBotId: botA.id })
    // Simulate legacy historical run where run_as_bot_id differs from owner_bot_id
    opengitDb
      .get()!
      .rawDb.prepare('UPDATE workflow_runs SET run_as_bot_id = ? WHERE id = ?')
      .run(botB.id, runDetail.id)

    const wfTaskId = `workflow-run:${runDetail.id}`
    const ownerCandidates = await tasksSvc.resolveTaskOwnerBotIds(wfTaskId)
    expect(ownerCandidates).toEqual([botA.id, botB.id])

    const listB = await tasksSvc.listTasks(botB.id)
    expect(listB.tasks.some((t) => t.taskId === wfTaskId)).toBe(true)

    const runTool = (callerBotId: string, callerName: string, toolName: string, args: Record<string, unknown>) =>
      catalog.executeTool(toolName, args, {
        botId: callerBotId,
        botName: callerName,
        homeDir: dir,
        profileIdentity: { profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' },
        emit: () => {},
      })

    // botB calls get_task without explicit botId -> succeeds!
    const getByB = await runTool(botB.id, botB.name, 'get_task', { taskId: wfTaskId })
    expect(getByB.isError).toBeFalsy()
    expect(getByB.text).toContain('Legacy Cross-Attributed Flow')

    // Unrelated botC calls get_task / cancel_task without explicit botId -> access_denied!
    const getByC = await runTool(botC.id, botC.name, 'get_task', { taskId: wfTaskId })
    expect(getByC.isError).toBe(true)
    expect((getByC.details as { code?: string })?.code).toBe('access_denied')

    const cancelByC = await runTool(botC.id, botC.name, 'cancel_task', { taskId: wfTaskId })
    expect(cancelByC.isError).toBe(true)
    expect((cancelByC.details as { code?: string })?.code).toBe('access_denied')

    // botB calls cancel_task without explicit botId -> succeeds!
    const cancelByB = await runTool(botB.id, botB.name, 'cancel_task', { taskId: wfTaskId })
    expect(cancelByB.isError).toBeFalsy()
    expect((cancelByB.details as { ok?: boolean })?.ok).toBe(true)
  })

  it('requires exact canonical ID ownership in get_task and cancel_task when botId is omitted (prevents foreign owner ID colliding with owned bot name slug)', async () => {
    const cancelCalls: Array<{ botId: string; taskId: string }> = []
    const getCalls: Array<{ botId: string; taskId: string }> = []
    const foreignOwnerId = 'qa-release' // canonical ID of an unrelated peer bot that equals caller sub-bot's name slug!
    const foreignTaskId = 'wait:foreign-wait-1'

    const fakeService = {
      listTasks: async () => ({
        botId: 'owner-1',
        tasks: [],
        activeCount: 0,
        totalCount: 0,
        hasMore: false,
      }),
      getTask: async (botId: string, taskId: string) => {
        getCalls.push({ botId, taskId })
        return null
      },
      cancelTask: async (input: { botId: string; taskId: string }) => {
        cancelCalls.push({ botId: input.botId, taskId: input.taskId })
        return { ok: true, outcome: 'cancelled' as const, taskId: input.taskId }
      },
      resolveTaskOwnerBotIds: async (taskId: string) => (taskId === foreignTaskId ? [foreignOwnerId] : []),
    }

    const catalog = new BotToolRegistry()
    registerBotTaskTools(catalog, {
      getService: () => fakeService as never,
      listBots: () => [
        { id: 'owner-1', name: 'Owner One', parentBotId: null },
        { id: 'calm-heron', name: 'QA / Release', parentBotId: 'owner-1' }, // name slug === 'qa-release' === foreignOwnerId!
        { id: foreignOwnerId, name: 'Foreign Peer', parentBotId: null },
      ],
    })

    const ctx = {
      botId: 'owner-1',
      botName: 'Owner One',
      homeDir: os.tmpdir(),
      profileIdentity: { profileId: 'p', profileName: 'P', authorName: 'A', email: 'a@b.c' },
      emit: () => {},
    }

    const getRes = await catalog.executeTool('get_task', { taskId: foreignTaskId }, ctx)
    expect(getRes.isError).toBe(true)
    expect((getRes.details as { code?: string })?.code).toBe('access_denied')
    expect(getCalls).toHaveLength(0)

    const cancelRes = await catalog.executeTool('cancel_task', { taskId: foreignTaskId }, ctx)
    expect(cancelRes.isError).toBe(true)
    expect((cancelRes.details as { code?: string })?.code).toBe('access_denied')
    expect(cancelCalls).toHaveLength(0)

    // Also verify when caller's OWN name slug equals the foreign owner's canonical ID
    const selfSlugCatalog = new BotToolRegistry()
    registerBotTaskTools(selfSlugCatalog, {
      getService: () => fakeService as never,
      listBots: () => [
        { id: 'owner-2', name: 'QA / Release', parentBotId: null },
        { id: foreignOwnerId, name: 'Foreign Peer', parentBotId: null },
      ],
    })
    const selfCtx = { ...ctx, botId: 'owner-2', botName: 'QA / Release' }
    const selfGetRes = await selfSlugCatalog.executeTool('get_task', { taskId: foreignTaskId }, selfCtx)
    expect(selfGetRes.isError).toBe(true)
    expect((selfGetRes.details as { code?: string })?.code).toBe('access_denied')
    const selfCancelRes = await selfSlugCatalog.executeTool('cancel_task', { taskId: foreignTaskId }, selfCtx)
    expect(selfCancelRes.isError).toBe(true)
    expect((selfCancelRes.details as { code?: string })?.code).toBe('access_denied')
    expect(getCalls).toHaveLength(0)
    expect(cancelCalls).toHaveLength(0)
  })
})
