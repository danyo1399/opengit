import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { AiModelRef } from '../src/shared/types'
import { BOT_INBOX_QUEUE_NAME, botInboxPartitionKey, type BotInboxItem } from '../src/shared/botInbox'
import { sanitizeBotSummaryForWeb } from '../src/shared/remoteWeb'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { createRoutineService } from '../src/main/botRoutines'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'

const tempDirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  clearActivity('bot')
  clearActivity('application')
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

async function makeTempDir(prefix = 'opengit-bot-disabled-'): Promise<string> {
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

const TEST_MODEL: AgentModelInfo = {
  provider: 'test',
  id: 'test-model',
  name: 'Test Model',
  images: true,
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 4_000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error('Timed out waiting for condition')
}

interface PromptInvocation {
  sessionId: string
  message: string
  aborted: boolean
}

function createControllableBackend(options: {
  models?: AgentModelInfo[]
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    emit: (event: AgentChatSessionEvent) => void
    setStreaming: (v: boolean) => void
    signal: AbortSignal
  }) => Promise<void> | void
  onSteer?: (ctx: {
    sessionId: string
    message: string
    emit: (event: AgentChatSessionEvent) => void
  }) => Promise<void> | void
} = {}) {
  const availableModels: AgentModelInfo[] = options.models !== undefined ? [...options.models] : [TEST_MODEL]
  const createdSessions: string[] = []
  const disposedSessions: string[] = []
  const abortedSessions: string[] = []
  const promptCalls: PromptInvocation[] = []
  const steerCalls: Array<{ sessionId: string; message: string }> = []
  const toolSetsBySession = new Map<string, CreateChatSessionOptions['toolSet']>()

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
    async complete() {
      return { text: 'summary', model: availableModels[0] ?? TEST_MODEL }
    },
    async runReadOnlyTask() {
      return { text: 'ok', model: availableModels[0] ?? TEST_MODEL }
    },
    async syncSettings() {
      // No-op.
    },
    shutdown() {
      // No-op.
    },
    async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const sessionId = sessionOpts.sessionId ?? 'session'
      createdSessions.push(sessionId)
      toolSetsBySession.set(sessionId, sessionOpts.toolSet)
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let currentModel: AgentModelInfo | null =
        (sessionOpts.preferredModel
          ? availableModels.find(
              (m) => m.provider === sessionOpts.preferredModel!.provider && m.id === sessionOpts.preferredModel!.id,
            )
          : undefined) ??
        availableModels[0] ??
        null
      let streaming = false
      let currentAbort: AbortController | null = null
      const emit = (event: AgentChatSessionEvent) => {
        for (const l of [...listeners]) l(event)
      }

      return {
        get model() {
          return currentModel
        },
        get reasoningEffort() {
          return 'off' as const
        },
        get isStreaming() {
          return streaming
        },
        get isCompacting() {
          return false
        },
        get sessionFile() {
          return sessionOpts.sessionFile ?? path.join(os.tmpdir(), `${sessionId}.jsonl`)
        },
        subscribe(cb: (event: AgentChatSessionEvent) => void) {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt(message: string) {
          streaming = true
          currentAbort = new AbortController()
          const record: PromptInvocation = { sessionId, message, aborted: false }
          promptCalls.push(record)
          try {
            if (options.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                emit,
                setStreaming: (v) => {
                  streaming = v
                },
                signal: currentAbort.signal,
              })
            } else {
              emit({ type: 'text', delta: `Reply to: ${message}` })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            record.aborted = currentAbort.signal.aborted
            streaming = false
            currentAbort = null
          }
        },
        async steer(message: string) {
          steerCalls.push({ sessionId, message })
          if (options.onSteer) {
            await options.onSteer({ sessionId, message, emit })
          }
        },
        clearQueue() {
          // No-op.
        },
        async abort() {
          abortedSessions.push(sessionId)
          if (currentAbort) {
            currentAbort.abort()
          }
          streaming = false
        },
        async compact() {
          return { summary: 'compacted', tokensBefore: 1_000 }
        },
        async setModel(ref: AiModelRef | null) {
          currentModel = ref ? availableModels.find((m) => m.id === ref.id) ?? currentModel : currentModel
          return currentModel
        },
        async syncModel(ref: AiModelRef | null) {
          currentModel = ref ? availableModels.find((m) => m.id === ref.id) ?? currentModel : currentModel
          return currentModel
        },
        setReasoningEffort() {
          return 'off' as const
        },
        syncReasoningEffort() {
          // No-op.
        },
        setReadOnly() {
          // No-op.
        },
        setContextFiles() {
          // No-op.
        },
        async reloadExtensions() {
          // No-op.
        },
        getActiveToolNames() {
          return [...(sessionOpts.toolSet?.activeTools ?? [])]
        },
        getContextStats() {
          return { estimatedTokens: 0, alreadyCompacted: false, hasHistory: false }
        },
        dispose() {
          disposedSessions.push(sessionId)
        },
      } as unknown as AgentChatSessionHandle
    },
  }

  return {
    backend,
    createdSessions,
    disposedSessions,
    abortedSessions,
    promptCalls,
    steerCalls,
    toolSetsBySession,
  }
}

describe('Bot enabled/disabled state (issue #249)', () => {
  it('migrates v43 bots.sqlite forward to v44 adding bots.disabled = 0, preserving bots, and isolating setBotDisabled from updateBot', async () => {
    const dir = await makeTempDir('opengit-disabled-mig-')
    const dbPath = path.join(dir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    const v43Migrations = BOTS_MIGRATIONS.filter((m) => m.version <= 43)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: v43Migrations,
      maxKnownVersion: 43,
      backup: { mode: 'none' },
    })
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, about, settings, greeted, unread, pinned)
         VALUES (?, ?, ?, ?, ?, '{}', 0, 0, 0)`,
      )
      .run('existing-bot', 'Existing Bot', 1_000, 1_000, 'Pre-v44 bot')
    raw.close()

    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())
    expect(BOTS_SCHEMA_VERSION).toBe(44)
    expect(db.getSchemaVersion()).toBe(44)
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    const existing = db.getBot('existing-bot')
    expect(existing).not.toBeNull()
    expect(existing!.disabled).toBe(false)

    const disabled = db.setBotDisabled('existing-bot', true)
    expect(disabled?.disabled).toBe(true)

    // updateBot must preserve disabled state untouched.
    const renamed = db.updateBot('existing-bot', { name: 'Renamed Bot', updatedAt: 2_000 })
    expect(renamed?.name).toBe('Renamed Bot')
    expect(renamed?.disabled).toBe(true)

    const reEnabled = db.setBotDisabled('existing-bot', false)
    expect(reEnabled?.disabled).toBe(false)
  })

  it('exposes disabled on BotSummary/RemoteWebBotSummary/team participants/list_bots/get_bot/bot_status, enforces per-bot non-cascade, rejects update_bot disabled/enabled, and protects POST /api/bots/:botId/disabled', async () => {
    const dir = await makeTempDir('opengit-disabled-api-')
    const { backend, createdSessions, toolSetsBySession } = createControllableBackend()
    const eventBus = createEventBus()
    const toolCatalog = new BotToolRegistry()
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      toolCatalog,
      eventBus,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    cleanups.push(() => bots.shutdown())
    await bots.ready

    const leader = await bots.api.create({ name: 'Team Leader', about: 'Leads the team' })
    const member = await bots.api.create({
      name: 'Worker Bot',
      about: 'Direct team member',
      parentBotId: leader.id,
    })
    expect(leader.disabled).toBe(false)
    expect(member.disabled).toBe(false)

    // Disable only the member (must NOT cascade to leader).
    const disabledMember = await bots.api.setDisabled(member.id, true)
    expect(disabledMember.disabled).toBe(true)
    const listed = await bots.api.list()
    expect(listed.bots.find((b) => b.id === leader.id)?.disabled).toBe(false)
    expect(listed.bots.find((b) => b.id === member.id)?.disabled).toBe(true)

    // RemoteWebBotSummary preserves disabled while stripping local paths.
    const webSummary = sanitizeBotSummaryForWeb(disabledMember)
    expect(webSummary.disabled).toBe(true)
    expect('homeDir' in webSummary).toBe(false)

    // Team participants expose disabled.
    const team = await bots.api.getTeam(leader.id)
    expect(team.participants.find((p) => p.botId === leader.id)?.disabled).toBe(false)
    expect(team.participants.find((p) => p.botId === member.id)?.disabled).toBe(true)

    // Activity audit log records owner disable transition under scope 'bot'.
    const botActivity = activityLog('bot')
    expect(botActivity.some((e) => e.botId === member.id && e.label === 'User: Disable bot')).toBe(true)

    // Hydrate leader so we can call bot tools directly (member must NOT be hydrated).
    await bots.api.prompt(leader.id, 'Hydrate leader')
    await waitUntil(() => createdSessions.includes(leader.id))
    expect(createdSessions).not.toContain(member.id)

    const leaderTools = toolSetsBySession.get(leader.id)?.customTools ?? []
    const getTool = (name: string) => {
      const tool = leaderTools.find((t) => t.name === name)
      expect(tool, `tool ${name} should exist`).toBeDefined()
      return tool!
    }

    // list_bots, get_bot, and bot_status expose disabled: true on member.
    const listRes = await getTool('list_bots').execute({ scope: 'team' }, undefined, 'tc-1')
    const listDetails = listRes.details as { bots: Array<{ id: string; disabled?: boolean }> }
    expect(listDetails.bots.find((b) => b.id === member.id)?.disabled).toBe(true)
    expect(listRes.text).toContain('disabled')

    const statusRes = await getTool('bot_status').execute({ botId: member.id }, undefined, 'tc-2')
    const statusDetails = statusRes.details as { status: { disabled?: boolean } }
    expect(statusDetails.status.disabled).toBe(true)
    expect(statusRes.text).toContain('Disabled: yes')

    const getRes = await getTool('get_bot').execute({ botId: member.id }, undefined, 'tc-3')
    const getDetails = getRes.details as { bot: { disabled?: boolean } }
    expect(getDetails.bot.disabled).toBe(true)
    expect(getRes.text).toContain('Disabled: yes')

    // update_bot strictly rejects disabled and enabled keys with invalid_args.
    for (const forbiddenKey of ['disabled', 'enabled'] as const) {
      const updRes = await getTool('update_bot').execute(
        {
          botId: member.id,
          [forbiddenKey]: false,
        },
        undefined,
        `tc-upd-${forbiddenKey}`,
      )
      expect(updRes.isError).toBe(true)
      expect((updRes.details as { code?: string; field?: string }).code).toBe('invalid_args')
      expect((updRes.details as { code?: string; field?: string }).field).toBe(forbiddenKey)
    }

    // Member is still disabled and still never spawned.
    expect((await bots.api.open(member.id)).bot.disabled).toBe(true)
    expect(createdSessions).not.toContain(member.id)

    // Remote Web POST /api/bots/:botId/disabled: auth, CSRF, method, body validation & live toggle.
    const remote = createRemoteWebServer({
      dataDir: () => dir,
      bots: bots.api,
      eventBus,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(() => remote.close())
    const { apiKey } = await remote.api.generateApiKey()
    const status = await remote.start()
    expect(status.running).toBe(true)

    // Unauthenticated -> 401
    const unauthRes = await fetch(`${status.url}/api/bots/${encodeURIComponent(member.id)}/disabled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled: false }),
    })
    expect(unauthRes.status).toBe(401)

    // Login
    const loginRes = await fetch(`${status.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    // Cross-origin CSRF -> 403
    const csrfRes = await fetch(`${status.url}/api/bots/${encodeURIComponent(member.id)}/disabled`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
        Cookie: cookie,
      },
      body: JSON.stringify({ disabled: false }),
    })
    expect(csrfRes.status).toBe(403)

    // Wrong method -> 405 Allow: POST
    const methodRes = await fetch(`${status.url}/api/bots/${encodeURIComponent(member.id)}/disabled`, {
      method: 'GET',
      headers: { Cookie: cookie },
    })
    expect(methodRes.status).toBe(405)
    expect(methodRes.headers.get('allow')).toBe('POST')

    // Invalid body -> 400
    const badBodyRes = await fetch(`${status.url}/api/bots/${encodeURIComponent(member.id)}/disabled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ disabled: 'yes' }),
    })
    expect(badBodyRes.status).toBe(400)

    // Valid toggle -> 200 sanitized RemoteWebBotSummary
    const enableRes = await fetch(`${status.url}/api/bots/${encodeURIComponent(member.id)}/disabled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ disabled: false }),
    })
    expect(enableRes.status).toBe(200)
    const enabledSummary = (await enableRes.json()) as { id: string; disabled?: boolean; homeDir?: string }
    expect(enabledSummary.id).toBe(member.id)
    expect(enabledSummary.disabled).toBe(false)
    expect(enabledSummary.homeDir).toBeUndefined()
  })

  it('queues user prompts (with attachments), DMs, team wakes, background/CLI-watch wakes, and Team Card wakes durably with ZERO live session spawns, survives restart, rejects compact/attachCliTerminal, protects queues from stop_bot, and drains FIFO on enable', async () => {
    const dir = await makeTempDir('opengit-disabled-queue-')
    const fixtureFile = path.join(dir, 'sample.png')
    await fs.writeFile(fixtureFile, Buffer.from(TINY_PNG_BASE64, 'base64'))

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite'), onAlert: () => undefined })
    sharedDb.open()
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()

    const ctrl1 = createControllableBackend()
    const bots1 = createBotsApi({
      backend: ctrl1.backend,
      dataDir: () => dir,
      queues,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    await bots1.ready

    const leader = await bots1.api.create({ name: 'Leader', about: 'Team leader' })
    const worker = await bots1.api.create({ name: 'Worker', about: 'Sub-bot', parentBotId: leader.id })
    await bots1.api.setDisabled(worker.id, true)

    // 1. User prompt + image attachment to disabled bot -> zero live sessions spawned, attachment persisted.
    await bots1.api.prompt(worker.id, 'First queued user prompt', {
      attachments: [{ path: fixtureFile }],
    })
    expect(ctrl1.createdSessions).not.toContain(worker.id)

    // 2. Direct message from leader via message_bot -> zero live sessions spawned on disabled worker.
    await bots1.api.prompt(leader.id, 'Wake leader for tools')
    await waitUntil(() => ctrl1.createdSessions.includes(leader.id))
    const leaderTools = ctrl1.toolSetsBySession.get(leader.id)?.customTools ?? []
    const messageBot = leaderTools.find((t) => t.name === 'message_bot')!
    const dmRes = await messageBot.execute(
      {
        botId: worker.id,
        text: 'Second queued DM from leader',
      },
      undefined,
      'tc-dm',
    )
    expect(dmRes.isError).toBeFalsy()
    expect(ctrl1.createdSessions).not.toContain(worker.id)

    // 3. Team mention via post_team_message -> zero live sessions spawned on disabled worker.
    const postTeam = leaderTools.find((t) => t.name === 'post_team_message')!
    const teamRes = await postTeam.execute(
      {
        text: '@worker Third queued team mention',
      },
      undefined,
      'tc-team',
    )
    expect(teamRes.isError).toBeFalsy()
    expect(ctrl1.createdSessions).not.toContain(worker.id)

    // 4. Background job wake & CLI agent watch wake -> durably queued, zero spawns.
    const bgWake = await bots1.deliverBackgroundJobWake(worker.id, [
      {
        botId: worker.id,
        botName: worker.name,
        jobId: 'job-bg-1',
        command: 'echo hi',
        cwd: dir,
        state: 'done',
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 120,
        outputBytes: 2,
        truncated: false,
        outputPreview: 'hi',
        outputPath: null,
        error: null,
        cancelReason: null,
        finishedAt: Date.now(),
      },
    ])
    expect(bgWake.status).toBe('queued')
    const cliWake = await bots1.deliverCliAgentWatchWake(worker.id, [
      {
        watchId: 'watch-1',
        botId: worker.id,
        cliAgentId: 'agent-1',
        harnessId: 'codex',
        agentName: 'Codex Agent',
        sessionName: null,
        taskPreview: 'Run tests',
        repoPath: dir,
        worktreePath: null,
        cwd: dir,
        branch: 'main',
        until: 'attention',
        outcome: 'completed',
        timedOut: false,
        triggerReason: 'Agent finished',
        status: 'idle',
        lifecycle: 'ended',
        liveActivity: null,
        exitCode: 0,
        exitReason: null,
        resumable: true,
        recordingEnabled: false,
        messageCount: 1,
        durationMs: 500,
        firedAt: Date.now(),
        latestTurnCompletion: null,
        finalAssistantMessage: null,
      },
    ])
    expect(cliWake.status).toBe('queued')
    expect(ctrl1.createdSessions).not.toContain(worker.id)

    // 5. Team Card watcher wake -> stays addressable, durably queued without spawning.
    const board = await bots1.api.createTeamBoard(leader.id, { name: 'Board' })
    const colId = board.columns[0].id
    const card = await bots1.api.createTeamCard(leader.id, {
      boardId: board.board.id,
      columnId: colId,
      title: 'Card for disabled bot',
      assigneeBotIds: [worker.id],
    })
    // Subscribe disabled worker as watcher directly via DB and update card as user -> emits outbox wake.
    bots1.getDb()!.teamCards.watchCard({
      teamId: leader.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: worker.id, actorNameAtEvent: worker.name },
      botId: worker.id,
      nameAtWatch: worker.name,
      at: Date.now(),
    })
    await bots1.api.updateTeamCard(leader.id, card.id, { title: 'Updated card title', expectedVersion: card.version })
    // Give background reconciler a beat.
    await new Promise((r) => setTimeout(r, 50))
    expect(ctrl1.createdSessions).not.toContain(worker.id)

    // 6. Manual compact rejects disabled bot without spawning.
    await expect(bots1.api.compact(worker.id)).rejects.toThrow(/disabled/i)
    expect(ctrl1.createdSessions).not.toContain(worker.id)

    // 7. stop_bot on disabled sub-bot MUST NOT wipe its durable queue.
    const stopBot = leaderTools.find((t) => t.name === 'stop_bot')!
    const stopRes = await stopBot.execute({ botId: worker.id }, undefined, 'tc-stop')
    expect(stopRes.isError).toBeFalsy()

    // Inspect durable queue & BotDetail: disabled, queuedCount >= 5, no missing-model queueBlockedReason.
    const detail1 = await bots1.api.open(worker.id)
    expect(detail1.bot.disabled).toBe(true)
    expect(detail1.bot.queueBlockedReason).toBeUndefined()
    expect(detail1.bot.queuedCount).toBeGreaterThanOrEqual(5)
    expect(detail1.transcript.queued?.length).toBeGreaterThanOrEqual(5)
    expect(ctrl1.createdSessions).not.toContain(worker.id)

    // Simulate app restart!
    await bots1.shutdown()
    queues.shutdown()
    sharedDb.close()

    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite'), onAlert: () => undefined })
    sharedDb2.open()
    cleanups.push(() => sharedDb2.close())
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    queues2.start()
    cleanups.push(() => queues2.shutdown())

    const ctrl2 = createControllableBackend()
    const bots2 = createBotsApi({
      backend: ctrl2.backend,
      dataDir: () => dir,
      queues: queues2,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    cleanups.push(() => bots2.shutdown())
    await bots2.ready

    // After restart while still disabled: ZERO sessions spawned and all queued items survived!
    await new Promise((r) => setTimeout(r, 80))
    expect(ctrl2.createdSessions).not.toContain(worker.id)
    const detailAfterRestart = await bots2.api.open(worker.id)
    expect(detailAfterRestart.bot.disabled).toBe(true)
    expect(detailAfterRestart.bot.queuedCount).toBe(detail1.bot.queuedCount)

    // Enable worker -> FIFO drain executes all survived queued prompts in order!
    const enabled = await bots2.api.setDisabled(worker.id, false)
    expect(enabled.disabled).toBe(false)
    await waitUntil(() => ctrl2.promptCalls.filter((c) => c.sessionId === worker.id).length >= 5, 6_000)

    const workerPrompts = ctrl2.promptCalls.filter((c) => c.sessionId === worker.id).map((c) => c.message)
    expect(workerPrompts[0]).toContain('First queued user prompt')
    expect(workerPrompts[0]).toContain('sample.png')
    expect(workerPrompts[1]).toContain('Second queued DM from leader')
    expect(workerPrompts[2]).toContain('Third queued team mention')
  })

  it('disabling an active bot immediately aborts active turn without deleting queued items, releases pendingSteers back to queued, never replays aborted turn, and resumes queued FIFO on enable', async () => {
    const dir = await makeTempDir('opengit-disabled-active-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite'), onAlert: () => undefined })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())

    const turn1Started = deferred<void>()
    const turn1Release = deferred<void>()

    const ctrl = createControllableBackend({
      onPrompt: async ({ message, emit, signal }) => {
        if (message.includes('ACTIVE_TURN_1')) {
          turn1Started.resolve()
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve()
              return
            }
            signal.addEventListener('abort', () => resolve(), { once: true })
            void turn1Release.promise.then(resolve)
          })
          emit({ type: 'settled', aborted: signal.aborted })
          return
        }
        emit({ type: 'text', delta: `Done: ${message}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const bots = createBotsApi({
      backend: ctrl.backend,
      dataDir: () => dir,
      queues,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    cleanups.push(() => bots.shutdown())
    await bots.ready

    const bot = await bots.api.create({ name: 'Active Bot', about: 'Tests active disable' })

    // Start active turn 1.
    void bots.api.prompt(bot.id, 'ACTIVE_TURN_1')
    await turn1Started.promise

    // Queue 2 items behind active turn 1; promote item 1 to active pendingSteer.
    await bots.api.prompt(bot.id, 'QUEUED_STEER_2')
    await bots.api.prompt(bot.id, 'QUEUED_FIFO_3')

    const detailBusy = await bots.api.open(bot.id)
    expect(detailBusy.transcript.queued?.length).toBe(2)
    const steerQueueId = detailBusy.transcript.queued![0].id
    await bots.api.steerQueued(bot.id, steerQueueId)
    expect(ctrl.steerCalls.some((s) => s.message.includes('QUEUED_STEER_2'))).toBe(true)

    // Disable while active turn + pendingSteer + queued item exist!
    const disabledSummary = await bots.api.setDisabled(bot.id, true)
    expect(disabledSummary.disabled).toBe(true)
    expect(disabledSummary.busy).toBe(false)
    expect(ctrl.abortedSessions).toContain(bot.id)
    expect(ctrl.disposedSessions).toContain(bot.id)

    // Both unstarted items (released pendingSteer + FIFO item 3) MUST remain durably queued in FIFO order!
    const queuedAfterDisable = queues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
      state: 'queued',
      partitionKey: botInboxPartitionKey(bot.id),
      limit: 20,
    })
    expect(queuedAfterDisable.map((m) => m.payload.text)).toEqual(['QUEUED_STEER_2', 'QUEUED_FIFO_3'])
    expect(queuedAfterDisable[0].payload.steering).toBe(false)

    // Re-enable -> executes QUEUED_STEER_2 then QUEUED_FIFO_3, NEVER replaying ACTIVE_TURN_1!
    await bots.api.setDisabled(bot.id, false)
    await waitUntil(
      () => ctrl.promptCalls.some((p) => p.message.includes('QUEUED_FIFO_3')),
      5_000,
    )

    const allMessages = ctrl.promptCalls.map((p) => p.message)
    expect(allMessages.filter((m) => m.includes('ACTIVE_TURN_1'))).toHaveLength(1)
    const idx2 = allMessages.findIndex((m) => m.includes('QUEUED_STEER_2'))
    const idx3 = allMessages.findIndex((m) => m.includes('QUEUED_FIFO_3'))
    expect(idx2).toBeGreaterThan(0)
    expect(idx3).toBeGreaterThan(idx2)
  })

  it('suspends routines while disabled, cancels active routine run with zero retry preserving per-routine enabled, rejects run_routine_now, skips missed one-offs, reschedules recurring strictly future on enable, and executes pre-disable queued routine items on enable', async () => {
    const dir = await makeTempDir('opengit-disabled-routines-')
    let fakeNow = Date.UTC(2027, 0, 10, 10, 0, 0) // 2027-01-10T10:00:00Z
    const nowFn = () => fakeNow

    const sharedDb = createSharedOpengitDb({
      filePath: () => path.join(dir, 'opengit.sqlite'),
      onAlert: () => undefined,
      now: nowFn,
    })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, now: nowFn, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())
    const jobs = createJobsService({ sharedDb, now: nowFn })
    jobs.start()
    cleanups.push(() => jobs.shutdown())

    const routineTurnStarted = deferred<void>()
    let routineServiceRef: ReturnType<typeof createRoutineService> | null = null

    const ctrl = createControllableBackend({
      onPrompt: async ({ message, emit, signal }) => {
        if (message.includes('Active routine instructions')) {
          routineTurnStarted.resolve()
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve()
              return
            }
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          emit({ type: 'settled', aborted: true })
          return
        }
        emit({ type: 'text', delta: 'Routine completed' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const bots = createBotsApi({
      backend: ctrl.backend,
      dataDir: () => dir,
      queues,
      now: nowFn,
      getRoutineService: () => routineServiceRef,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    cleanups.push(() => bots.shutdown())
    await bots.ready

    const routines = createRoutineService({
      getDb: () => bots.getDb(),
      jobs,
      bots: {
        deliverRoutineTrigger: (input) => bots.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (botId, routineId) => bots.hasQueuedRoutinePrompt(botId, routineId),
        hasPendingRoutineRun: (runId) => bots.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (botId, routineId, opts) =>
          bots.cancelQueuedRoutinePrompts(botId, routineId, opts),
        getBotName: (botId) => bots.getBotContext(botId)?.botName ?? null,
        getActiveTurnLineage: (botId) => bots.getActiveTurnLineage(botId),
      },
      getTimezone: () => 'UTC',
      now: nowFn,
    })
    routineServiceRef = routines

    const bot = await bots.api.create({ name: 'Routine Bot', about: 'Tests routine gating' })

    // Create 3 routines: one active one-off, one recurring cron, one future one-off that will miss while disabled.
    const activeOneOff = routines.createRoutine(bot.id, {
      name: 'Active One-Off',
      instructions: 'Active routine instructions',
      schedule: { kind: 'once', at: '2027-01-10T10:30:00Z' },
    }).routine
    const recurring = routines.createRoutine(bot.id, {
      name: 'Hourly Cron',
      instructions: 'Hourly check',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    }).routine
    const missedOneOff = routines.createRoutine(bot.id, {
      name: 'Missed One-Off',
      instructions: 'Should be skipped if missed while disabled',
      schedule: { kind: 'once', at: '2027-01-10T10:15:00Z' },
    }).routine
    const pausedByUser = routines.createRoutine(bot.id, {
      name: 'Already Paused',
      instructions: 'Must remain paused after enable',
      schedule: { kind: 'cron', expression: '30 * * * *' },
    }).routine
    routines.setRoutineEnabled(bot.id, pausedByUser.id, false)

    // Start activeOneOff via runRoutineNow (active turn running), AND queue a pre-disable routine prompt behind it!
    const activeRun = (await routines.runRoutineNow(bot.id, activeOneOff.id)).run
    await routineTurnStarted.promise
    const preDisableQueuedRun = (await routines.runRoutineNow(bot.id, recurring.id)).run
    expect(bots.hasPendingRoutineRun(preDisableQueuedRun.id)).toBe(true)

    // Disable bot while activeRun is running!
    await bots.api.setDisabled(bot.id, true)

    // 1. Aborted active routine run finalized as `cancelled` with zero retry, per-routine `enabled` preserved!
    const db = bots.getDb()!
    const finalizedActive = db.getRoutineRun(activeRun.id)
    expect(finalizedActive?.status).toBe('cancelled')
    expect(finalizedActive?.retryable).toBe(false)
    expect(db.getRoutine(activeOneOff.id)?.enabled).toBe(true)
    expect(db.getRoutine(recurring.id)?.enabled).toBe(true)
    expect(db.getRoutine(missedOneOff.id)?.enabled).toBe(true)
    expect(db.getRoutine(pausedByUser.id)?.enabled).toBe(false)

    // 2. Pending fire jobs cancelled; no new fire jobs scheduled on create/update/setRoutineEnabled/timezone change.
    expect(jobs.getScheduled(`routine.fire:${recurring.id}`)).toBeNull()
    expect(jobs.getScheduled(`routine.fire:${missedOneOff.id}`)).toBeNull()

    routines.onTimezoneChanged('America/New_York')
    expect(jobs.getScheduled(`routine.fire:${recurring.id}`)).toBeNull()

    const createdWhileDisabled = routines.createRoutine(bot.id, {
      name: 'Created While Disabled',
      instructions: 'Future cron',
      schedule: { kind: 'cron', expression: '15 * * * *' },
    }).routine
    expect(createdWhileDisabled.enabled).toBe(true)
    expect(createdWhileDisabled.nextRunAt).toBeNull()
    expect(jobs.getScheduled(`routine.fire:${createdWhileDisabled.id}`)).toBeNull()

    routines.updateRoutine(bot.id, createdWhileDisabled.id, {
      schedule: { kind: 'cron', expression: '20 * * * *' },
    })
    expect(jobs.getScheduled(`routine.fire:${createdWhileDisabled.id}`)).toBeNull()

    routines.setRoutineEnabled(bot.id, createdWhileDisabled.id, false)
    routines.setRoutineEnabled(bot.id, createdWhileDisabled.id, true)
    expect(jobs.getScheduled(`routine.fire:${createdWhileDisabled.id}`)).toBeNull()

    // 3. runRoutineNow rejects with disabled error.
    await expect(routines.runRoutineNow(bot.id, recurring.id)).rejects.toThrow(/disabled/i)

    // 4. Defensive deliverRoutineTrigger rejects disabled bot.
    const defensiveDelivery = await bots.deliverRoutineTrigger({
      botId: bot.id,
      routineId: recurring.id,
      runId: 'run-defensive',
      text: 'Should not enqueue',
      origin: {
        kind: 'system',
        source: 'routine',
        label: 'Routine',
        routineId: recurring.id,
        routineName: recurring.name,
        runId: 'run-defensive',
      },
    })
    expect(defensiveDelivery.status).toBe('dropped_disabled')

    // 5. Pre-disable queued routine prompt is still pending in bot.inbox!
    expect(bots.hasPendingRoutineRun(preDisableQueuedRun.id)).toBe(true)

    // Advance clock 2 hours (past missedOneOff 10:15 and past hourly cron 11:00 -> now 12:05).
    fakeNow = Date.UTC(2027, 0, 10, 12, 5, 0)

    // Re-enable bot!
    await bots.api.setDisabled(bot.id, false)

    // Missed one-off marked `skipped` (not fired / no catch-up).
    const missedRuns = db.listRoutineRuns(missedOneOff.id, 10)
    expect(missedRuns.some((r) => r.status === 'skipped')).toBe(true)
    expect(jobs.getScheduled(`routine.fire:${missedOneOff.id}`)).toBeNull()

    // Recurring cron rescheduled strictly in the future (> 12:05 -> 13:00Z) with zero catch-up!
    const recurringAfterEnable = db.getRoutine(recurring.id)!
    expect(recurringAfterEnable.nextRunAt).toBe(Date.UTC(2027, 0, 10, 13, 0, 0))
    const recurringJob = jobs.getScheduled(`routine.fire:${recurring.id}`)
    expect(recurringJob).not.toBeNull()
    expect(recurringJob!.runAt).toBe(Date.UTC(2027, 0, 10, 13, 0, 0))

    // Already-paused routine stays paused with no fire job.
    expect(db.getRoutine(pausedByUser.id)?.enabled).toBe(false)
    expect(jobs.getScheduled(`routine.fire:${pausedByUser.id}`)).toBeNull()

    // Pre-disable queued routine prompt executes FIFO on enable!
    await waitUntil(
      () => ctrl.promptCalls.some((p) => p.message.includes('Hourly check')),
      5_000,
    )
  })

  it('reconcileOnStartup for a disabled bot finalizes pre-crash interrupted runs as cancelled with zero retry, preserves pre-disable queued routine runs, marks overdue one-offs skipped, and never arms fire jobs', async () => {
    const dir = await makeTempDir('opengit-disabled-startup-')
    let fakeNow = Date.UTC(2027, 0, 12, 10, 0, 0)
    const nowFn = () => fakeNow

    const sharedDb = createSharedOpengitDb({
      filePath: () => path.join(dir, 'opengit.sqlite'),
      onAlert: () => undefined,
      now: nowFn,
    })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, now: nowFn, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())
    const jobs = createJobsService({ sharedDb, now: nowFn })
    jobs.start()
    cleanups.push(() => jobs.shutdown())

    const ctrl = createControllableBackend()
    let routineServiceRef: ReturnType<typeof createRoutineService> | null = null
    const bots = createBotsApi({
      backend: ctrl.backend,
      dataDir: () => dir,
      queues,
      now: nowFn,
      getRoutineService: () => routineServiceRef,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    cleanups.push(() => bots.shutdown())
    await bots.ready

    const bot = await bots.api.create({ name: 'Crash Recovery Bot', about: 'Tests startup reconcile while disabled' })
    const db = bots.getDb()!
    const rInterrupted = db.createRoutine({
      id: 'rtn-interrupted',
      botId: bot.id,
      name: 'Interrupted Cron',
      instructions: 'Do work',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 * * * *',
      enabled: true,
      nextRunAt: fakeNow - 60_000,
      createdAt: fakeNow - 3_600_000,
      updatedAt: fakeNow - 3_600_000,
    })
    const orphanedRun = db.createRoutineRun({
      id: 'run-orphaned',
      routineId: rInterrupted.id,
      scheduledFor: fakeNow - 60_000,
      attempt: 1,
      maxAttempts: 3,
      status: 'running',
      triggerKind: 'scheduled',
      retryable: null,
      summary: null,
      error: null,
      startedAt: fakeNow - 55_000,
      finishedAt: null,
    })

    const rOverdueOnce = db.createRoutine({
      id: 'rtn-overdue-once',
      botId: bot.id,
      name: 'Overdue Once',
      instructions: 'One-off task',
      scheduleKind: 'once',
      runAt: fakeNow - 30_000,
      cronExpression: null,
      enabled: true,
      nextRunAt: fakeNow - 30_000,
      createdAt: fakeNow - 3_600_000,
      updatedAt: fakeNow - 3_600_000,
    })

    // Disable bot before startup reconciliation.
    await bots.api.setDisabled(bot.id, true)

    const routines = createRoutineService({
      getDb: () => bots.getDb(),
      jobs,
      bots: {
        deliverRoutineTrigger: (input) => bots.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (botId, routineId) => bots.hasQueuedRoutinePrompt(botId, routineId),
        hasPendingRoutineRun: (runId) => bots.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (botId, routineId, opts) =>
          bots.cancelQueuedRoutinePrompts(botId, routineId, opts),
        getBotName: (botId) => bots.getBotContext(botId)?.botName ?? null,
        getActiveTurnLineage: (botId) => bots.getActiveTurnLineage(botId),
      },
      getTimezone: () => 'UTC',
      now: nowFn,
    })
    routineServiceRef = routines
    routines.reconcileOnStartup()

    // Orphaned non-queued run finalized as cancelled with zero retry; per-routine enabled preserved.
    const recovered = db.getRoutineRun(orphanedRun.id)!
    expect(recovered.status).toBe('cancelled')
    expect(recovered.retryable).toBe(false)
    expect(db.getRoutine(rInterrupted.id)?.enabled).toBe(true)
    expect(jobs.getScheduled(`routine.fire:${rInterrupted.id}`)).toBeNull()

    // Overdue one-off marked skipped with zero fire job armed.
    const overdueRuns = db.listRoutineRuns(rOverdueOnce.id, 10)
    expect(overdueRuns.some((r) => r.status === 'skipped')).toBe(true)
    expect(jobs.getScheduled(`routine.fire:${rOverdueOnce.id}`)).toBeNull()

    // Zero sessions spawned.
    expect(ctrl.createdSessions).toHaveLength(0)
  })

  it('rejects attachCliTerminal and compact on disabled CLI-backed bots without spawning a PTY', async () => {
    const dir = await makeTempDir('opengit-disabled-cli-')
    const ctrl = createControllableBackend()
    const bots = createBotsApi({
      backend: ctrl.backend,
      dataDir: () => dir,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    cleanups.push(() => bots.shutdown())
    await bots.ready

    const cliBot = await bots.api.create({
      name: 'CLI Bot',
      about: 'Antigravity CLI bot',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    await bots.api.setDisabled(cliBot.id, true)

    await expect(bots.api.attachCliTerminal(cliBot.id, { cols: 80, rows: 24 })).rejects.toThrow(/disabled/i)
    await expect(bots.api.compact(cliBot.id)).rejects.toThrow(/disabled/i)
    expect(ctrl.createdSessions).toHaveLength(0)
  })
})
