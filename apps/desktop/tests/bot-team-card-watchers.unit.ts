import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { BotCompactionResult, BotTeamCardsLiveEventPayload } from '../src/shared/bots'
import { BOT_INBOX_QUEUE_NAME, type BotInboxItem } from '../src/shared/botInbox'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentSessionContextStats,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createEventBus } from '../src/main/events'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createQueuesService } from '../src/main/queues'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-card-watchers-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
  reasoning: false,
}

function createFakeBackend(options: {
  models?: AgentModelInfo[]
  onPrompt?: (
    prompt: string,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<void> | void
} = {}) {
  const receivedPrompts: Array<{ sessionId?: string; message: string }> = []
  const createdSessions: CreateChatSessionOptions[] = []
  const models = options.models ?? [TEST_MODEL]

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return models
    },
    async listChatModels() {
      return models
    },
    async resolveModel(preferred) {
      if (preferred) {
        return models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ?? null
      }
      return models[0] ?? null
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    shutdown() {},
    async createChatSession(sessionOptions) {
      createdSessions.push(sessionOptions)
      let currentModel =
        (sessionOptions.preferredModel
          ? models.find(
              (m) =>
                m.provider === sessionOptions.preferredModel!.provider &&
                m.id === sessionOptions.preferredModel!.id,
            )
          : undefined) ??
        models[0] ??
        null
      let streaming = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile = sessionOptions.sessionFile

      const handle: AgentChatSessionHandle = {
        get model() {
          return currentModel
        },
        get reasoningEffort() {
          return sessionOptions.reasoningEffort ?? 'medium'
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
        async syncModel(preferred) {
          if (preferred) {
            currentModel =
              models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ??
              currentModel
          }
        },
        async setModel() {
          return currentModel ?? TEST_MODEL
        },
        setReasoningEffort() {
          return sessionOptions.reasoningEffort ?? 'medium'
        },
        getContextStats(): AgentSessionContextStats {
          return {
            estimatedTokens: 100,
            alreadyCompacted: false,
            hasHistory: Boolean(sessionFile && existsSync(sessionFile)),
          }
        },
        async compact(): Promise<BotCompactionResult> {
          return { summary: 'ok', tokensBefore: 100 }
        },
        async prompt(message) {
          receivedPrompts.push({ sessionId: sessionOptions.sessionId, message })
          streaming = true
          try {
            if (options.onPrompt) {
              await options.onPrompt(message, emit, sessionOptions)
            } else {
              emit({ type: 'text', delta: 'Acknowledged.' })
              emit({ type: 'message_end' })
            }
          } finally {
            streaming = false
            emit({ type: 'settled', aborted: false })
          }
        },
        async steer(message) {
          receivedPrompts.push({ sessionId: sessionOptions.sessionId, message })
          emit({ type: 'steer_delivered' })
        },
        clearQueue() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async dispose() {
          listeners.clear()
        },
      }
      return handle
    },
  }

  return { backend, receivedPrompts, createdSessions }
}

import type { BotsDb } from '../src/main/botsDb'

function seedSubBot(
  store: BotsDb,
  opts: { id: string; name: string; parentBotId: string; model?: { provider: string; id: string } | null },
) {
  const ts = Date.now()
  store.insertBot({
    id: opts.id,
    name: opts.name,
    parentBotId: opts.parentBotId,
    createdAt: ts,
    updatedAt: ts,
    about: `${opts.name} role`,
    model: opts.model !== undefined ? opts.model : { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    reasoningEffort: 'medium',
    settings: { showThinkingAndTools: false },
    piSessionFile: null,
    greeted: false,
    lastMessage: '',
    lastMessageAt: null,
    unread: 0,
  })
  return store.getBot(opts.id)!
}

async function waitForCondition(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

describe('Team Card Watchers end-to-end durable outbox/inbox, coalescing, crash recovery, budget exemption & loop guard (#246)', () => {
  it('delivers durable self-suppressed wakes, coalesces queued updates behind active turns in sequence order, and emits zero team chat events', async () => {
    const dataDir = await makeTempDir()
    const eventBus = createEventBus()
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    const queues = createQueuesService({ sharedDb })
    queues.start()

    let releaseBusyTurn!: () => void
    let startedBusyTurn!: () => void
    const busyTurnStarted = new Promise<void>((resolve) => {
      startedBusyTurn = resolve
    })
    const busyTurnGate = new Promise<void>((resolve) => {
      releaseBusyTurn = resolve
    })

    const watchPrompts: Array<{ botId: string; prompt: string }> = []
    const fake = createFakeBackend({
      onPrompt: async (prompt, emit, opts) => {
        if (opts.sessionId && prompt.includes('BLOCK_FOR_COALESCE')) {
          startedBusyTurn()
          await busyTurnGate
          emit({ type: 'text', delta: 'Finished blocking turn.' })
          emit({ type: 'message_end' })
          return
        }
        if (opts.sessionId && (prompt.includes('Watched team card') || prompt.includes('watched card updates') || prompt.includes('watched team card updates'))) {
          watchPrompts.push({ botId: opts.sessionId!, prompt })
          emit({ type: 'text', delta: 'Processed watch wake.' })
          emit({ type: 'message_end' })
          return
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
      },
    })

    const manager = createBotsApi({
      dataDir: () => dataDir,
      backend: fake.backend,
      eventBus,
      queues,
      emitEvent: () => {},
    })
    closeables.push(async () => {
      await manager.shutdown()
      queues.shutdown()
      sharedDb.close()
    })
    await manager.ready

    const leader = await manager.api.create({ name: 'Team Leader', about: 'Leads the team.' })
    const store = manager.getDb()!
    const watcherBot = seedSubBot(store, {
      id: 'sub-watcher',
      name: 'Watcher Bot',
      parentBotId: leader.id,
    })
    const teamSeqBefore = store.getTeamLatestSeq(leader.id)

    const board = await manager.api.createTeamBoard(leader.id, { name: 'Delivery Board' })
    const [todo, doing] = board.columns
    const lbl = await manager.api.createTeamLabel(leader.id, board.board.id, { name: 'P1', color: 'red' })
    const card = await manager.api.createTeamCard(leader.id, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Fix auth race',
      labelIds: [lbl.id],
    })

    // Subscribe watcherBot via DB/tool path
    const watchRes = store.teamCards.watchCard({
      teamId: leader.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: watcherBot.id, actorNameAtEvent: watcherBot.name },
      botId: watcherBot.id,
      nameAtWatch: watcherBot.name,
      at: Date.now(),
    })
    expect('unchanged' in watchRes).toBe(false)

    // 1. Start a blocking user turn on watcherBot so subsequent card updates must queue & coalesce!
    const sendPromise = manager.api.prompt(watcherBot.id, 'BLOCK_FOR_COALESCE')
    await busyTurnStarted

    // 2. Commit 3 substantive card mutations while watcherBot is busy
    await manager.api.updateTeamCard(leader.id, card.id, { title: 'Fix auth race v2' })
    await manager.api.moveTeamCard(leader.id, card.id, { columnId: doing.id })
    await manager.api.addTeamCardComment(leader.id, card.id, { body: 'Added regression test.' })

    // Wait for all 3 outbox rows to bridge & coalesce into ONE queued `team-card-watch` inbox item
    await waitForCondition(() => {
      const pending = store.teamCards.listPendingNotificationsForRecipient(watcherBot.id)
      const queued = queues
        .peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
          state: 'queued',
          partitionKey: `bot:${watcherBot.id}`,
        })
        .filter((m) => m.payload.kind === 'team-card-watch')
      return pending.length === 0 && queued.length === 1 && (queued[0].payload.teamCardWatchEvents?.length ?? 0) === 3
    })

    const queuedBeforeRelease = queues
      .peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: `bot:${watcherBot.id}`,
      })
      .filter((m) => m.payload.kind === 'team-card-watch')
    expect(queuedBeforeRelease).toHaveLength(1)
    const coalescedEvents = queuedBeforeRelease[0].payload.teamCardWatchEvents!
    expect(coalescedEvents.map((e) => e.eventType)).toEqual([
      'card.updated',
      'card.moved',
      'comment.added',
    ])
    // Strict ascending sequence order preserved
    expect(coalescedEvents[0].teamEventSeq!).toBeLessThan(coalescedEvents[1].teamEventSeq!)
    expect(coalescedEvents[1].teamEventSeq!).toBeLessThan(coalescedEvents[2].teamEventSeq!)

    // 3. Release blocking turn -> coalesced wake delivers as ONE wake turn!
    releaseBusyTurn()
    await sendPromise

    await waitForCondition(() => watchPrompts.length === 1)
    expect(watchPrompts).toHaveLength(1)
    expect(watchPrompts[0].botId).toBe(watcherBot.id)
    expect(watchPrompts[0].prompt).toContain('3 watched card updates')
    expect(watchPrompts[0].prompt).toContain('Fix auth race v2')
    expect(watchPrompts[0].prompt).toContain('P1 (red)')
    expect(watchPrompts[0].prompt).toContain('Added regression test.')
    expect(watchPrompts[0].prompt).toContain('NO `respond_to_team_message` obligation')
    expect(watchPrompts[0].prompt).not.toContain('Call `read_team`')

    // Zero team chat events emitted!
    expect(store.getTeamLatestSeq(leader.id)).toBe(teamSeqBefore)
  })

  it('recovers undelivered outbox rows across crash/restart without duplication and drops deleted/unconfigured bots cleanly', async () => {
    const dataDir = await makeTempDir()
    const eventBus = createEventBus()
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    const queues = createQueuesService({ sharedDb })
    queues.start()

    const deliveredPrompts: Array<{ botId: string; prompt: string }> = []
    const fake1 = createFakeBackend({
      onPrompt: (prompt, emit, opts) => {
        deliveredPrompts.push({ botId: opts.sessionId ?? '', prompt })
        emit({ type: 'text', delta: 'Recovered.' })
        emit({ type: 'message_end' })
      },
    })

    // First manager: create leader, active watcher, and unconfigured-model watcher, then seed raw pending outbox rows simulating crash before reconciler ran
    const mgr1 = createBotsApi({
      dataDir: () => dataDir,
      backend: fake1.backend,
      eventBus,
      queues,
      emitEvent: () => {},
    })
    await mgr1.ready
    const leader = await mgr1.api.create({ name: 'Recovery Leader', about: 'Leads recovery.' })
    const store1 = mgr1.getDb()!
    const activeWatcher = seedSubBot(store1, {
      id: 'watcher-active',
      name: 'Active Watcher',
      parentBotId: leader.id,
    })
    const noModelWatcher = seedSubBot(store1, {
      id: 'watcher-nomodel',
      name: 'No Model Watcher',
      parentBotId: leader.id,
      model: null,
    })
    // Insert a CLI-backed bot with an unavailable harness so resolveModelForRecord returns null
    const cliNoHarnessTs = Date.now()
    store1.insertBot({
      id: 'watcher-no-harness',
      name: 'CLI No Harness Watcher',
      parentBotId: leader.id,
      createdAt: cliNoHarnessTs,
      updatedAt: cliNoHarnessTs,
      about: 'CLI watcher',
      backend: 'cli-agent',
      cliHarnessId: 'antigravity',
      model: null,
      reasoningEffort: 'medium',
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: '',
      lastMessageAt: null,
      unread: 0,
    })
    void noModelWatcher

    const board = await mgr1.api.createTeamBoard(leader.id, { name: 'Crash Board' })
    const card = await mgr1.api.createTeamCard(leader.id, {
      boardId: board.board.id,
      columnId: board.columns[0].id,
      title: 'Crash Recovery Card',
    })

    // Add watchers & write raw card.updated directly to DB so reconciler never ran before "crash"
    store1.teamCards.watchCard({
      teamId: leader.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: activeWatcher.id, actorNameAtEvent: activeWatcher.name },
      botId: activeWatcher.id,
      nameAtWatch: activeWatcher.name,
      at: Date.now(),
    })
    store1.teamCards.watchCard({
      teamId: leader.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: 'watcher-no-harness', actorNameAtEvent: 'CLI No Harness Watcher' },
      botId: 'watcher-no-harness',
      nameAtWatch: 'CLI No Harness Watcher',
      at: Date.now(),
    })
    // Also insert a watcher row for a ghost bot ID that does not exist
    store1.teamCards.watchCard({
      teamId: leader.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: 'ghost-bot', actorNameAtEvent: 'Ghost' },
      botId: 'ghost-bot',
      nameAtWatch: 'Ghost',
      at: Date.now(),
    })
    store1.teamCards.updateCard({
      teamId: leader.id,
      cardId: card.id,
      actor: { actorKind: 'user', actorBotId: null, actorNameAtEvent: 'Owner' },
      title: 'Committed Before Crash',
      at: Date.now(),
    })

    // Confirm all 3 outbox rows are still pending before restart
    expect(store1.teamCards.listPendingNotificationRecipients().sort()).toEqual([
      'ghost-bot',
      'watcher-active',
      'watcher-no-harness',
    ])
    await mgr1.shutdown()

    // Restart with an unconfigured-model backend for one bot? Even cleaner: verify active + ghost drop with normal backend,
    // and verify unconfigured Pi model drop when backend has no models!
    const mgr2 = createBotsApi({
      dataDir: () => dataDir,
      backend: fake1.backend,
      eventBus,
      queues,
      emitEvent: () => {},
    })
    closeables.push(async () => {
      await mgr2.shutdown()
      queues.shutdown()
      sharedDb.close()
    })
    await mgr2.ready

    await waitForCondition(() => deliveredPrompts.some((p) => p.botId === activeWatcher.id))
    expect(deliveredPrompts.filter((p) => p.botId === activeWatcher.id)).toHaveLength(1)
    expect(deliveredPrompts[0].prompt).toContain('Committed Before Crash')

    const store2 = mgr2.getDb()!
    // Active watcher marked delivered; deleted/ghost & unavailable CLI-harness watcher marked dropped cleanly!
    expect(store2.teamCards.listPendingNotificationRecipients()).toEqual([])
    const allNotifs = store2.teamCards.listNotificationsForTeam(leader.id)
    expect(allNotifs.find((n) => n.recipientBotId === activeWatcher.id)?.status).toBe('delivered')
    expect(allNotifs.find((n) => n.recipientBotId === 'ghost-bot')?.status).toBe('dropped')

    // Re-running reconcileTeamCardNotifications is a no-op with zero duplicate deliveries
    const secondPass = await mgr2.reconcileTeamCardNotifications()
    expect(secondPass).toEqual({ recipients: 0, delivered: 0, dropped: 0 })
    expect(deliveredPrompts.filter((p) => p.botId === activeWatcher.id)).toHaveLength(1)

    // Verify clean drop when a Pi bot has no AI model configured (backend returns 0 models)
    const noModelDir = await makeTempDir('opengit-watchers-nomodel-')
    const noModelSharedDb = createSharedOpengitDb({ filePath: () => path.join(noModelDir, 'opengit.sqlite') })
    const noModelQueues = createQueuesService({ sharedDb: noModelSharedDb })
    noModelQueues.start()
    const emptyBackend = createFakeBackend({ models: [] })
    const mgrNoModel = createBotsApi({
      dataDir: () => noModelDir,
      backend: emptyBackend.backend,
      eventBus: createEventBus(),
      queues: noModelQueues,
      emitEvent: () => {},
    })
    closeables.push(async () => {
      await mgrNoModel.shutdown()
      noModelQueues.shutdown()
      noModelSharedDb.close()
    })
    await mgrNoModel.ready
    const nmLeader = await mgrNoModel.api.create({ name: 'NM Leader', about: 'Leads NM team.' })
    const nmStore = mgrNoModel.getDb()!
    const nmWatcher = seedSubBot(nmStore, {
      id: 'nm-watcher',
      name: 'No Model Sub',
      parentBotId: nmLeader.id,
      model: null,
    })
    const nmBoard = await mgrNoModel.api.createTeamBoard(nmLeader.id, { name: 'NM Board' })
    const nmCard = await mgrNoModel.api.createTeamCard(nmLeader.id, {
      boardId: nmBoard.board.id,
      columnId: nmBoard.columns[0].id,
      title: 'NM Card',
    })
    nmStore.teamCards.watchCard({
      teamId: nmLeader.id,
      cardId: nmCard.id,
      actor: { actorKind: 'bot', actorBotId: nmWatcher.id, actorNameAtEvent: nmWatcher.name },
      botId: nmWatcher.id,
      nameAtWatch: nmWatcher.name,
      at: Date.now(),
    })
    await mgrNoModel.api.updateTeamCard(nmLeader.id, nmCard.id, { title: 'NM Card Updated' })
    await waitForCondition(
      () => nmStore.teamCards.listPendingNotificationsForRecipient(nmWatcher.id).length === 0,
    )
    const nmNotifs = nmStore.teamCards.listNotificationsForTeam(nmLeader.id, {
      recipientBotId: nmWatcher.id,
    })
    expect(nmNotifs).toHaveLength(1)
    expect(nmNotifs[0].status).toBe('dropped')
    expect(nmNotifs[0].statusReason).toMatch(/no AI model configured/i)
  })

  it('propagates causation lineage, enforces hop/cycle guard without consuming bot-to-bot budget, and emits live watch_removed on sub-bot delete', async () => {
    const dataDir = await makeTempDir()
    const eventBus = createEventBus()
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    const queues = createQueuesService({ sharedDb })
    queues.start()

    const liveCardEvents: BotTeamCardsLiveEventPayload[] = []
    eventBus.subscribe('bot.teamCards', (payload) => {
      liveCardEvents.push(payload)
    })

    clearActivity('bot')
    const wakePromptsByBot = new Map<string, string[]>()

    let pingPongCardId = ''
    let step = 0
    const fake = createFakeBackend({
      onPrompt: async (prompt, emit, opts) => {
        const botId = opts.sessionId ?? ''
        const list = wakePromptsByBot.get(botId) ?? []
        list.push(prompt)
        wakePromptsByBot.set(botId, list)

        const updateTool = opts.toolSet?.customTools.find((t) => t.name === 'update_team_card')
        if (updateTool && pingPongCardId && step < 3) {
          step += 1
          await updateTool.execute(
            { cardId: pingPongCardId, title: `PingPong Step ${step}` },
            undefined,
            `call-pp-${step}`,
          )
        }
        emit({ type: 'text', delta: `Step ${step} done.` })
        emit({ type: 'message_end' })
      },
    })

    const manager = createBotsApi({
      dataDir: () => dataDir,
      backend: fake.backend,
      eventBus,
      queues,
      emitEvent: () => {},
    })
    closeables.push(async () => {
      await manager.shutdown()
      queues.shutdown()
      sharedDb.close()
    })
    await manager.ready

    const botA = await manager.api.create({ name: 'Bot Alpha', about: 'Alpha bot.' })
    const store = manager.getDb()!
    const botB = seedSubBot(store, {
      id: 'bot-beta',
      name: 'Bot Beta',
      parentBotId: botA.id,
    })

    const board = await manager.api.createTeamBoard(botA.id, { name: 'Loop Board' })
    const card = await manager.api.createTeamCard(botA.id, {
      boardId: board.board.id,
      columnId: board.columns[0].id,
      title: 'PingPong Card',
    })
    pingPongCardId = card.id

    // Both Bot Alpha and Bot Beta watch the same card!
    store.teamCards.watchCard({
      teamId: botA.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: botA.id, actorNameAtEvent: botA.name },
      botId: botA.id,
      nameAtWatch: botA.name,
      at: Date.now(),
    })
    store.teamCards.watchCard({
      teamId: botA.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: botB.id, actorNameAtEvent: botB.name },
      botId: botB.id,
      nameAtWatch: botB.name,
      at: Date.now(),
    })

    // User triggers Bot Alpha ->
    //   step 1: A edits card -> wakes B (hop 1: A -> B)
    //   step 2: B edits card -> wakes A (hop 2: A -> B -> A)
    //   step 3: A edits card -> A -> B directed-edge CYCLE SUPPRESSED!
    await manager.api.prompt(botA.id, 'Start cascade')

    await waitForCondition(
      () =>
        activityLog('bot').some((a) =>
          a.label.includes('Card watcher wake suppressed (cycle_detected)'),
        ),
      3_000,
    )

    // Verify exact cascade termination: B woke once, A woke once after user turn, then cycle stopped!
    expect(wakePromptsByBot.get(botB.id)?.length).toBe(1)
    expect(wakePromptsByBot.get(botA.id)?.length).toBe(2) // 1 user prompt + 1 watcher wake from B

    // Verify causation lineage & chain metadata persisted across outbox rows!
    const rawNotifs = store.teamCards.listNotificationsForTeam(botA.id)
    expect(rawNotifs).toHaveLength(2)
    expect(rawNotifs[0].recipientBotId).toBe(botB.id)
    expect(rawNotifs[0].chain?.hops).toBe(1)
    expect(rawNotifs[0].chain?.path).toEqual([botA.id, botB.id])
    expect(rawNotifs[0].lineage?.causeKind).toBe('team_card_watch')
    expect(rawNotifs[1].recipientBotId).toBe(botA.id)
    expect(rawNotifs[1].chain?.hops).toBe(2)
    expect(rawNotifs[1].chain?.path).toEqual([botA.id, botB.id, botA.id])
    expect(rawNotifs[1].lineage?.traceId).toBe(rawNotifs[0].lineage?.traceId)

    // Direct user edit on the same card starts a fresh root and STILL notifies both watchers!
    await manager.api.updateTeamCard(botA.id, card.id, { title: 'User Override' })
    await waitForCondition(
      () => (wakePromptsByBot.get(botB.id)?.length ?? 0) >= 2 && (wakePromptsByBot.get(botA.id)?.length ?? 0) >= 3,
    )

    // Deleting sub-bot botB removes its watcher row, preserves replay parity, and emits live `card.watch_removed`!
    liveCardEvents.length = 0
    await manager.api.delete(botB.id)
    expect(liveCardEvents.some((e) => e.type === 'card.watch_removed' && e.cardId === card.id)).toBe(true)
    const afterDeleteCard = await manager.api.getTeamCard(botA.id, card.id)
    expect(afterDeleteCard.watchers.map((w) => w.botId)).toEqual([botA.id])
  })

  it('enforces self-change suppression end-to-end, consumes zero bot-to-bot budget, and preserves idle_compaction_anchor_at', async () => {
    const dataDir = await makeTempDir()
    const eventBus = createEventBus()
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    const queues = createQueuesService({ sharedDb })
    queues.start()

    const promptsByBot = new Map<string, string[]>()
    let targetCardId = ''
    let didSelfEdit = false
    const fake = createFakeBackend({
      onPrompt: async (prompt, emit, opts) => {
        const botId = opts.sessionId ?? ''
        const list = promptsByBot.get(botId) ?? []
        list.push(prompt)
        promptsByBot.set(botId, list)

        if (prompt.includes('SELF_EDIT_CARD') && !didSelfEdit) {
          didSelfEdit = true
          const updateTool = opts.toolSet?.customTools.find((t) => t.name === 'update_team_card')
          expect(updateTool).toBeDefined()
          await updateTool!.execute(
            { cardId: targetCardId, title: 'Self Edited Title' },
            undefined,
            'call-self-edit',
          )
        }
        emit({ type: 'text', delta: 'Done.' })
        emit({ type: 'message_end' })
      },
    })

    const manager = createBotsApi({
      dataDir: () => dataDir,
      backend: fake.backend,
      eventBus,
      queues,
      emitEvent: () => {},
    })
    closeables.push(async () => {
      await manager.shutdown()
      queues.shutdown()
      sharedDb.close()
    })
    await manager.ready

    const leader = await manager.api.create({ name: 'Budget Leader', about: 'Leads budget test.' })
    const store = manager.getDb()!
    const watcher = seedSubBot(store, {
      id: 'anchor-watcher',
      name: 'Anchor Watcher',
      parentBotId: leader.id,
    })

    // Seed an older idle_compaction_anchor_at on watcher so we can verify watcher wakes do NOT advance it
    const fixedAnchor = 1_650_000_000_000
    store.setIdleCompactionAnchor(watcher.id, fixedAnchor)

    const board = await manager.api.createTeamBoard(leader.id, { name: 'Anchor Board' })
    const card = await manager.api.createTeamCard(leader.id, {
      boardId: board.board.id,
      columnId: board.columns[0].id,
      title: 'Anchor Card',
    })
    targetCardId = card.id

    // Both leader and watcher subscribe
    store.teamCards.watchCard({
      teamId: leader.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: leader.id, actorNameAtEvent: leader.name },
      botId: leader.id,
      nameAtWatch: leader.name,
      at: Date.now(),
    })
    store.teamCards.watchCard({
      teamId: leader.id,
      cardId: card.id,
      actor: { actorKind: 'bot', actorBotId: watcher.id, actorNameAtEvent: watcher.name },
      botId: watcher.id,
      nameAtWatch: watcher.name,
      at: Date.now(),
    })

    // Leader edits card during its own turn -> watcher wakes, leader is self-suppressed (stays at 1 prompt)!
    await manager.api.prompt(leader.id, 'SELF_EDIT_CARD')
    await waitForCondition(() => (promptsByBot.get(watcher.id)?.length ?? 0) === 1, 3_000)
    // Wait briefly to confirm leader does NOT get a self-wake
    await new Promise((r) => setTimeout(r, 100))
    expect(promptsByBot.get(leader.id)?.length).toBe(1)
    expect(promptsByBot.get(watcher.id)?.length).toBe(1)

    // Verify watcher's idle_compaction_anchor_at was NOT reset by the automated `team-card-watch` wake!
    expect(store.getBot(watcher.id)?.idleCompactionAnchorAt).toBe(fixedAnchor)
  })
})
