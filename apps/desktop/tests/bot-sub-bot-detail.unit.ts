/**
 * Unit tests for #185: sub-bot detail, direct user chat, management parity,
 * top-level-only rejections, and Remote Web channel sanitization.
 */
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { buildBotListViewModel, defaultBotBuiltinGroupCollapseState } from '../src/shared/bots'
import { sanitizeBotChannelDetailForWeb, sanitizeBotChannelLiveEventForWeb } from '../src/shared/remoteWeb'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createRoutineService, type RoutineService } from '../src/main/botRoutines'
import { openOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createWorkflowsService } from '../src/main/workflows'
import { ToolCatalog } from '../src/main/toolCatalog'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-sub-bot-detail-unit-'): Promise<string> {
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

const MODEL_A: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'model-a',
  name: 'Model A',
  reasoning: true,
  images: false,
}

const MODEL_B: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'model-b',
  name: 'Model B',
  reasoning: true,
  images: true,
}

function createFakeBackend(options?: {
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    personaPrompt: string
    emit: (event: AgentChatSessionEvent) => void
  }) => Promise<void> | void
}) {
  const promptCalls: Array<{ sessionId: string; message: string; personaPrompt: string }> = []
  const compactCalls: Array<{ sessionId: string; instructions?: string }> = []
  const steerCalls: Array<{ sessionId: string; message: string }> = []
  const beforeSettleCalls: Array<{ sessionId: string; result: unknown }> = []

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [MODEL_A, MODEL_B]
    },
    async listChatModels() {
      return [MODEL_A, MODEL_B]
    },
    async resolveModel(ref) {
      if (ref?.id === MODEL_B.id) return MODEL_B
      return MODEL_A
    },
    async complete() {
      return { text: 'ok', model: MODEL_A }
    },
    async runReadOnlyTask() {
      return { text: 'ok', model: MODEL_A }
    },
    async syncSettings() {},
    async createChatSession(sessionOptions: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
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
        await fs.writeFile(sessionFile, '{"type":"session"}\n', 'utf8')
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return MODEL_A
        },
        get isStreaming() {
          return streaming
        },
        get isCompacting() {
          return false
        },
        sessionFile,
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
            if (options?.onPrompt) {
              await options.onPrompt({ sessionId, message, personaPrompt: currentPersona, emit })
            } else {
              emit({ type: 'text', delta: `Reply to: ${message}` })
              emit({ type: 'message_end' })
            }
            const beforeSettle = await sessionOptions.beforeSettle?.({ outcome: 'completed' })
            beforeSettleCalls.push({ sessionId, result: beforeSettle })
            emit({ type: 'settled', aborted: false })
          } finally {
            streaming = false
          }
        },
        async steer(message) {
          steerCalls.push({ sessionId, message })
          emit({ type: 'steer_delivered' })
        },
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async setModel() {
          return MODEL_A
        },
        async syncModel() {},
        setReasoningEffort(effort) {
          return effort
        },
        setPersonaPrompt(p) {
          currentPersona = p
        },
        setContextFiles() {},
        setReadOnly() {},
        async reloadExtensions() {},
        async compact(instructions) {
          compactCalls.push({ sessionId, instructions })
          emit({ type: 'notice', tone: 'info', text: 'Compacted conversation.' })
          return { summary: 'Compacted.', tokensBefore: 1000 }
        },
        dispose() {
          listeners.clear()
        },
      }
      return handle
    },
    shutdown() {},
  }

  return { backend, promptCalls, compactCalls, steerCalls, beforeSettleCalls }
}

describe('Sub-bot detail, direct user chat, management parity, and guards (#185)', () => {
  it('supports sub-bot updates, inherited section AGENTS.md, and rejects top-level-only mutations', async () => {
    const dir = await makeTempDir()
    const eventBus = createEventBus()
    const { backend } = createFakeBackend()
    const botsMgr = createBotsApi({ backend, dataDir: () => dir, eventBus })
    closeables.push(async () => {
      await botsMgr.shutdown()
      eventBus.dispose()
    })

    const group = await botsMgr.api.createGroup('Platform')
    const owner = await botsMgr.api.create({ name: 'Owner Bot', about: 'Coordinates work.' })
    await botsMgr.api.setBotGroup(owner.id, group.id)
    const sub = await botsMgr.api.create({
      name: 'Worker Sub',
      about: 'Initial role.',
      parentBotId: owner.id,
      mcpServers: ['docs'],
    })

    // Sub-bots stay hidden from top-level Bots list view model while present in bots.list()
    const listInfo = await botsMgr.api.list()
    expect(listInfo.bots.some((b) => b.id === sub.id)).toBe(true)
    const viewModel = buildBotListViewModel(listInfo.bots, listInfo.groups, defaultBotBuiltinGroupCollapseState())
    const renderedIds = viewModel.sections.flatMap((s) => s.rows.map((r) => r.bot.id))
    expect(renderedIds).toEqual([owner.id])
    expect(renderedIds).not.toContain(sub.id)

    // Top-level-only mutations remain strictly rejected for sub-bots
    await expect(botsMgr.api.setPinned(sub.id, true)).rejects.toThrow(/sub-bots cannot be pinned/i)
    await expect(botsMgr.api.setBotGroup(sub.id, group.id)).rejects.toThrow(/sub-bots cannot be assigned to sections/i)
    await expect(botsMgr.api.getChannel(sub.id)).rejects.toThrow(/only top-level bots own a channel/i)
    await expect(
      botsMgr.api.create({ name: 'Nested Sub', about: 'Disallowed', parentBotId: sub.id }),
    ).rejects.toThrow(/sub-bot|channel|nested|direct/i)

    // Sub-bot updates (name, about, avatar, model, reasoning, MCP servers) succeed
    const updated = await botsMgr.api.update(sub.id, {
      name: 'Worker Sub v2',
      about: 'Updated role.',
      model: { provider: MODEL_B.provider, id: MODEL_B.id },
      reasoningEffort: 'high',
      mcpServers: ['docs', 'github'],
      avatarColor: 'purple',
      avatarEmoji: '🦊',
    })
    expect(updated.name).toBe('Worker Sub v2')
    expect(updated.about).toBe('Updated role.')
    expect(updated.parentBotId).toBe(owner.id)
    expect(updated.groupId).toBeNull()
    expect(updated.pinned).toBe(false)
    expect(updated.model).toEqual({ provider: MODEL_B.provider, id: MODEL_B.id })
    expect(updated.reasoningEffort).toBe('high')
    expect(updated.mcpServers).toEqual(['docs', 'github'])
    expect(updated.avatarColor).toBe('purple')
    expect(updated.avatarEmoji).toBe('🦊')

    // Backend remains fixed at creation
    await expect(
      botsMgr.api.update(sub.id, { backend: 'cli-agent', harnessId: 'antigravity' }),
    ).rejects.toThrow(/backend|cannot be changed|fixed/i)

    // AGENTS.md reflects updated metadata + inherited parent section
    const agentsMd = await fs.readFile(path.join(updated.homeDir, 'AGENTS.md'), 'utf8')
    expect(agentsMd).toContain('name: Worker Sub v2')
    expect(agentsMd).toContain('Updated role.')
    expect(agentsMd).toContain('section: Platform')
    expect(agentsMd).toContain('You belong to the "Platform" section.')

    // Channel recorded bot.renamed event for sub-bot rename
    const channel = await botsMgr.api.getChannel(owner.id)
    expect(channel.events.some((e) => e.type === 'bot.renamed' && e.payload.newName === 'Worker Sub v2')).toBe(true)
  })

  it('allows direct user chat with a sub-bot with no response obligation and no parent channel settle wake', async () => {
    const dir = await makeTempDir()
    const eventBus = createEventBus()
    const { backend, promptCalls, beforeSettleCalls, compactCalls } = createFakeBackend()
    const botsMgr = createBotsApi({ backend, dataDir: () => dir, eventBus })
    closeables.push(async () => {
      await botsMgr.shutdown()
      eventBus.dispose()
    })

    const owner = await botsMgr.api.create({ name: 'Parent Bot', about: 'Owner.' })
    const sub = await botsMgr.api.create({ name: 'Direct Sub', about: 'Helper.', parentBotId: owner.id })

    // Send a direct user prompt to the sub-bot
    const settledPromise = new Promise<void>((resolve) => {
      const unsub = eventBus.subscribe('bot.event', (payload) => {
        if (payload.botId === sub.id && payload.event.type === 'settled') {
          unsub()
          resolve()
        }
      })
    })
    await botsMgr.api.prompt(sub.id, 'Direct user question for sub-bot')
    await settledPromise

    expect(promptCalls.some((c) => c.sessionId === sub.id && c.message.includes('Direct user question'))).toBe(true)
    // No response-obligation reminder continuation was injected
    expect(beforeSettleCalls.filter((c) => c.sessionId === sub.id && c.result !== undefined)).toHaveLength(0)

    // Parent channel must NOT have a bot.turn.settled event from a direct user turn
    const channel = await botsMgr.api.getChannel(owner.id)
    expect(channel.events.filter((e) => e.type === 'bot.turn.settled')).toHaveLength(0)

    // Parent bot must have received zero wake messages
    const ownerDetail = await botsMgr.api.open(owner.id)
    expect(ownerDetail.transcript.items).toHaveLength(0)

    // Sub-bot transcript, pins, search, compaction, and New conversation all work identically to top-level bots
    const subDetail = await botsMgr.api.open(sub.id)
    expect(subDetail.transcript.items.some((i) => i.kind === 'user' && i.text.includes('Direct user question'))).toBe(true)
    expect(subDetail.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Reply to:'))).toBe(true)

    const assistantMsg = subDetail.transcript.items.find((i) => i.kind === 'assistant')
    expect(assistantMsg?.id).toBeDefined()
    const pins = await botsMgr.api.setMessagePinned(sub.id, Number(assistantMsg!.id), true)
    expect(pins).toHaveLength(1)

    const hits = await botsMgr.api.searchMessages(sub.id, { query: 'Direct user question' })
    expect(hits.length).toBeGreaterThanOrEqual(1)

    await botsMgr.api.compact(sub.id, 'Focus on summary')
    expect(compactCalls.some((c) => c.sessionId === sub.id)).toBe(true)

    const cleared = await botsMgr.api.newConversation(sub.id)
    expect(cleared.botId).toBe(sub.id)
    expect(cleared.deletedMessages).toBeGreaterThanOrEqual(2)
    expect(cleared.deletedPins).toBe(1)

    const afterClear = await botsMgr.api.open(sub.id)
    expect(afterClear.transcript.items).toHaveLength(0)
  })

  it('supports sub-bot Knowledge, #182 Skill Library inclusions/opt-out, Routines, Workflows, and Metrics filter options', async () => {
    const dir = await makeTempDir()
    const eventBus = createEventBus()
    const { backend } = createFakeBackend()
    const catalog = new ToolCatalog()
    const opengitDb = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    const queues = createQueuesService({ db: opengitDb.rawDb, eventBus, manual: true })
    const jobs = createJobsService({ db: opengitDb.rawDb, eventBus, manual: true })
    let routineRef: RoutineService | null = null
    const workflowsSvc = createWorkflowsService({
      db: opengitDb.rawDb,
      queues,
      jobs,
      events: eventBus,
      toolCatalog: catalog,
      resolveBotContext: (botId) => botsMgr.getBotContext(botId),
    })
    workflowsSvc.register()
    queues.start()
    jobs.start()
    workflowsSvc.start()
    const botsMgr = createBotsApi({
      backend,
      dataDir: () => dir,
      eventBus,
      getWorkflowsService: () => workflowsSvc,
      getRoutineService: () => routineRef,
    })
    const routineService = createRoutineService({
      getDb: () => botsMgr.getDb(),
      jobs,
      bots: {
        deliverRoutineTrigger: (input) => botsMgr.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (botId, routineId) => botsMgr.hasQueuedRoutinePrompt(botId, routineId),
        getBotName: (botId) => botsMgr.getBotContext(botId)?.botName ?? null,
      },
      getTimezone: () => botsMgr.getUserContext().timezone,
    })
    routineRef = routineService
    closeables.push(async () => {
      await workflowsSvc.shutdown()
      await jobs.shutdown()
      await queues.shutdown()
      opengitDb.close()
      await botsMgr.shutdown()
      eventBus.dispose()
    })

    const owner = await botsMgr.api.create({ name: 'Owner', about: 'Owner.' })
    const sub = await botsMgr.api.create({ name: 'Ops Sub', about: 'Ops helper.', parentBotId: owner.id })

    // Knowledge + #182 profile Skill Library inclusion & opt-out
    const libRes = await botsMgr.api.saveLibrarySkill({
      name: 'shared-deploy',
      description: 'Shared deployment runbook.',
      content: 'Run smoke checks first.',
      includeInAllBots: true,
    })
    let inclusions = await botsMgr.api.listBotSkillInclusions(sub.id)
    expect(inclusions.some((i) => i.name === 'shared-deploy' && i.effective && i.mode === 'inherit')).toBe(true)

    inclusions = await botsMgr.api.setBotSkillInclusion(
      sub.id,
      { source: 'library', id: String(libRes.skill.id) },
      'exclude',
    )
    expect(inclusions.some((i) => i.name === 'shared-deploy' && !i.effective && i.mode === 'exclude')).toBe(true)

    const localSkill = await botsMgr.api.saveSkill(sub.id, {
      name: 'sub-triage',
      description: 'Sub-bot local triage skill.',
      content: 'Check logs.',
    })
    expect(localSkill.name).toBe('sub-triage')
    const knowledge = await botsMgr.api.listKnowledge(sub.id)
    expect(knowledge.some((k) => k.name === 'sub-triage')).toBe(true)

    // Routines scoped to sub-bot
    const routine = await botsMgr.api.createRoutine(sub.id, {
      name: 'Sub Health Check',
      instructions: 'Check status',
      schedule: { kind: 'cron', expression: '0 9 * * *' },
    })
    const routines = await botsMgr.api.listRoutines(sub.id)
    expect(routines.some((r) => r.id === routine.id && r.botId === sub.id)).toBe(true)
    const toggled = await botsMgr.api.setRoutineEnabled(sub.id, routine.id, false)
    expect(toggled.enabled).toBe(false)

    // Workflows owned by sub-bot
    const wf = await workflowsSvc.api.create({
      name: 'Sub Workflow',
      description: 'Owned by sub-bot.',
      code: 'async function run() { return { ok: true } }',
      ownerBotId: sub.id,
      runAsBotId: sub.id,
      enabled: true,
    })
    expect(wf.ownerBotId).toBe(sub.id)
    expect(wf.runAsBotId).toBe(sub.id)
    expect((await workflowsSvc.api.list({ ownerBotId: sub.id })).map((w) => w.id)).toEqual([wf.id])
    expect(await workflowsSvc.api.list({ ownerBotId: owner.id })).toHaveLength(0)

    // Metrics filter options include sub-bot
    const dashboard = await botsMgr.api.getMetricsDashboard({ from: 0, to: Date.now() + 60_000 })
    expect(dashboard.filterOptions.bots.some((b) => b.id === sub.id && b.name === 'Ops Sub')).toBe(true)

    // Deleting sub-bot retains workflow (disabled + owner cleared) and retains channel history with bot.left
    await botsMgr.api.delete(sub.id)
    const preservedWf = await workflowsSvc.api.get(wf.id)
    expect(preservedWf?.ownerBotId).toBeNull()
    expect(preservedWf?.enabled).toBe(false)

    const channelAfter = await botsMgr.api.getChannel(owner.id)
    expect(channelAfter.events.some((e) => e.type === 'bot.left' && e.payload.botId === sub.id)).toBe(true)
    expect(channelAfter.participants.some((p) => p.botId === sub.id && p.status === 'left')).toBe(true)
  })

  it('sanitizes local paths from Remote Web channel detail and live channel events', () => {
    const detail = sanitizeBotChannelDetailForWeb({
      channelId: 'bot-owner',
      ownerBotId: 'bot-owner',
      participants: [],
      events: [
        {
          channelId: 'bot-owner',
          seq: 1,
          type: 'message.posted',
          actorBotId: 'bot-owner',
          at: 1000,
          payload: {
            senderBotId: 'bot-owner',
            senderNameAtSend: 'Owner',
            recipientBotId: 'bot-sub',
            mentions: [{ botId: 'bot-sub', nameAtSend: 'Sub' }],
            text: 'Inspect /Users/alice/secret/file.txt now',
          },
        },
        {
          channelId: 'bot-owner',
          seq: 2,
          type: 'bot.turn.settled',
          actorBotId: 'bot-sub',
          at: 2000,
          payload: {
            botId: 'bot-sub',
            botNameAtSend: 'Sub',
            parentBotId: 'bot-owner',
            status: 'error',
            summary: 'Failed reading /Users/alice/secret/file.txt',
            error: 'ENOENT /Users/alice/secret/file.txt',
          },
        },
      ],
      hasMore: false,
      oldestSeq: 1,
      newestSeq: 2,
      latestSeq: 2,
      totalEvents: 2,
    })

    expect(JSON.stringify(detail)).not.toContain('/Users/alice')
    const live = sanitizeBotChannelLiveEventForWeb({
      channelId: 'bot-owner',
      latestSeq: 1,
      event: detail.events[0],
    })
    expect(JSON.stringify(live)).not.toContain('/Users/alice')
  })

  it('populates CLI-backed sub-bot metadata and config updates cleanly', async () => {
    const dir = await makeTempDir()
    const eventBus = createEventBus()
    const { backend } = createFakeBackend()
    const botsMgr = createBotsApi({ backend, dataDir: () => dir, eventBus })
    closeables.push(async () => {
      await botsMgr.shutdown()
      eventBus.dispose()
    })

    const owner = await botsMgr.api.create({ name: 'CLI Owner', about: 'Owner.' })
    const cliSub = await botsMgr.api.create({
      name: 'CLI Worker',
      about: 'Runs Antigravity CLI.',
      parentBotId: owner.id,
      backend: 'cli-agent',
      harnessId: 'antigravity',
      cliModel: 'gemini-2.5-pro',
      cliReasoningEffort: 'high',
    })
    expect(cliSub.backend).toBe('cli-agent')
    expect(cliSub.cliHarnessId).toBe('antigravity')
    expect(cliSub.cliModel).toBe('gemini-2.5-pro')
    expect(cliSub.cliReasoningEffort).toBe('high')

    const updated = await botsMgr.api.update(cliSub.id, {
      cliModel: 'gemini-2.5-flash',
      cliReasoningEffort: 'low',
    })
    expect(updated.cliModel).toBe('gemini-2.5-flash')
    expect(updated.cliReasoningEffort).toBe('low')

    // Reject Pi model change on CLI-backed sub-bot
    await expect(
      botsMgr.api.setModel(cliSub.id, { provider: MODEL_A.provider, id: MODEL_A.id }),
    ).rejects.toThrow(/CLI|cliModel/i)

    // Ensure DB persisted values cleanly
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    try {
      const row = db.getBot(cliSub.id)
      expect(row?.cliModel).toBe('gemini-2.5-flash')
      expect(row?.cliReasoningEffort).toBe('low')
      expect(row?.parentBotId).toBe(owner.id)
    } finally {
      db.close()
    }
  })
})
