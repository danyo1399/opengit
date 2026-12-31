/**
 * Comprehensive unit tests for Issue #186:
 * - `update_bot` tool schema, registration, policy, MCP bridge exposure, validation,
 *   partial-patch atomicity, appearance/image pipeline, no base64/path leakage,
 *   channel rename, AGENTS.md refresh, live idle/post-turn model/CLI/MCP reload,
 *   degraded DB / abort guards, and audit/metrics.
 * - Shared owner-target authorization matrix (`resolveOwnedTargetBot`).
 * - Target-scoped `botId` support across rules, skills (#182 rules), attachments,
 *   routines (with `complete_routine` self-only), and workflows (`ownerBotId`/`runAsBotId` locked).
 * - Shared `toolSummary` and `toolInput` formatting for `update_bot` and target-aware tools.
 */
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { toolInput, toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import { BOT_AVATAR_DIR_NAME, renderBotAgentsMd } from '../src/shared/bots'
import type { AppEvents } from '../src/shared/types'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createRoutineService } from '../src/main/botRoutines'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import {
  BOT_SUB_BOT_TOOL_NAMES,
  createSubBotTools,
  registerSubBotTools,
  resolveOwnedTargetBot,
} from '../src/main/botSubBots'
import { registerRetrievalBotTools } from '../src/main/botTools'
import { registerAttachmentBotTools } from '../src/main/botAttachmentTools'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { openOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { defaultBotProfileIdentity } from '../src/main/toolCatalog'
import { registerWorkflowBotTools } from '../src/main/workflowBotTools'
import { createWorkflowsService } from '../src/main/workflows'

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const TINY_PNG_2_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-owner-tools-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

async function promptAndWaitForSettled(
  bots: ReturnType<typeof createBotsApi>,
  eventBus: ReturnType<typeof createEventBus>,
  botId: string,
  text: string,
  timeoutMs = 5_000,
): Promise<{ aborted: boolean }> {
  let settledResolve!: (payload: { aborted: boolean }) => void
  let settledReject!: (error: Error) => void
  const settled = new Promise<{ aborted: boolean }>((resolve, reject) => {
    settledResolve = resolve
    settledReject = reject
  })
  const timer = setTimeout(() => {
    settledReject(new Error(`Timed out after ${timeoutMs}ms waiting for bot ${botId} turn to settle`))
  }, timeoutMs)
  const unsubscribe = eventBus.subscribe('bot.settled', (payload) => {
    if (payload.botId !== botId) return
    settledResolve({ aborted: payload.aborted })
  })
  try {
    await bots.api.prompt(botId, text)
    return await settled
  } finally {
    clearTimeout(timer)
    unsubscribe()
  }
}

beforeEach(() => {
  clearActivity('bot')
})

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
  clearActivity('bot')
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: true,
  reasoning: true,
}

const ALT_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'alt-model',
  name: 'Alt Model',
  images: false,
  reasoning: true,
}

interface FakeToolResult {
  text: string
  details?: unknown
  isError?: boolean
  blocked?: boolean
}

function createFakeBotBackend(options: {
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, args: Record<string, unknown>, toolCallId?: string) => Promise<FakeToolResult>
    aborted: () => boolean
  }) => Promise<void> | void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const setModelCalls: Array<{ sessionId: string; provider: string; id: string }> = []
  const syncModelCalls: Array<{ sessionId: string; model: { provider: string; id: string } | null }> = []
  const setReasoningCalls: Array<{ sessionId: string; effort: string }> = []
  const reloadMcpCalls: Array<{ sessionId: string; servers: string[] }> = []
  const contextFileUpdates: Array<{ sessionId: string; files: string[] }> = []
  let activeToolCallSeq = 0

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL, ALT_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL, ALT_MODEL]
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
    async createChatSession(sessionOptions) {
      createdSessions.push(sessionOptions)
      const sessionId = sessionOptions.sessionId ?? 'session'
      let currentModel: AgentModelInfo = TEST_MODEL
      let streaming = false
      let aborted = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile = sessionOptions.sessionFile
      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.writeFile(sessionFile, '', 'utf8')
      }

      const callTool = async (
        toolName: string,
        args: Record<string, unknown>,
        toolCallId = `tc-${++activeToolCallSeq}`,
      ): Promise<FakeToolResult> => {
        const decision = await sessionOptions.beforeToolCall({
          toolCallId,
          toolName,
          input: args,
        })
        if (decision?.block) {
          const summary = toolSummary(toolName, args)
          emit({ type: 'tool_start', id: toolCallId, name: toolName, summary })
          emit({ type: 'tool_end', id: toolCallId, isError: true, output: decision.reason })
          return { text: decision.reason, blocked: true, isError: true }
        }
        const tool = (sessionOptions.toolSet?.customTools ?? sessionOptions.customTools ?? []).find(
          (item) => item.name === toolName,
        )
        if (!tool) throw new Error(`Custom tool ${toolName} not found`)
        const summary = toolSummary(toolName, args)
        const input = toolInput(toolName, args, summary)
        emit({ type: 'tool_start', id: toolCallId, name: toolName, summary, ...(input ? { input } : {}) })
        const result = await tool.execute(args)
        emit({ type: 'tool_end', id: toolCallId, isError: Boolean(result.isError), output: result.text })
        return { text: result.text, details: result.details, isError: Boolean(result.isError) }
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return currentModel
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
        async prompt(message) {
          streaming = true
          aborted = false
          try {
            if (options.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                sessionOptions,
                emit,
                callTool,
                aborted: () => aborted,
              })
            } else {
              emit({ type: 'text', delta: 'ok' })
              emit({ type: 'message_end' })
            }
          } finally {
            streaming = false
            emit({ type: 'settled', aborted })
          }
        },
        async steer() {},
        async abort() {
          aborted = true
        },
        async setModel(provider, id) {
          setModelCalls.push({ sessionId, provider, id })
          const found = [TEST_MODEL, ALT_MODEL].find((m) => m.provider === provider && m.id === id)
          if (found) currentModel = found
          return found ?? currentModel
        },
        async syncModel(model) {
          syncModelCalls.push({ sessionId, model })
        },
        setReasoningEffort(effort) {
          setReasoningCalls.push({ sessionId, effort })
          return effort
        },
        setContextFiles(files) {
          contextFileUpdates.push({ sessionId, files: [...files] })
        },
        async reloadExtensions(mcpConfig) {
          reloadMcpCalls.push({
            sessionId,
            servers: Object.keys(mcpConfig?.servers ?? {}),
          })
        },
        dispose() {},
      }
      return handle
    },
  }

  return {
    backend,
    createdSessions,
    setModelCalls,
    syncModelCalls,
    setReasoningCalls,
    reloadMcpCalls,
    contextFileUpdates,
  }
}

describe('Shared owner-target authorization matrix (TR-1, FR-2, FR-8)', () => {
  const bots = [
    { id: 'bot-owner', name: 'Owner', parentBotId: null },
    { id: 'bot-sub-1', name: 'Sub One', parentBotId: 'bot-owner' },
    { id: 'bot-sub-2', name: 'Sub Two', parentBotId: 'bot-owner' },
    { id: 'bot-peer', name: 'Peer', parentBotId: null },
    { id: 'bot-peer-sub', name: 'Peer Sub', parentBotId: 'bot-peer' },
  ]

  it('allows self and owner->direct-sub-bot, rejects all unauthorized targets with allowed target hints', () => {
    // Self default (omitted) and explicit self
    expect(resolveOwnedTargetBot('bot-owner', undefined, bots)).toMatchObject({
      allowed: true,
      targetBotId: 'bot-owner',
      isSelf: true,
    })
    expect(resolveOwnedTargetBot('bot-owner', 'bot-owner', bots)).toMatchObject({
      allowed: true,
      targetBotId: 'bot-owner',
      isSelf: true,
    })
    expect(resolveOwnedTargetBot('bot-sub-1', undefined, bots)).toMatchObject({
      allowed: true,
      targetBotId: 'bot-sub-1',
      isSelf: true,
    })
    expect(resolveOwnedTargetBot('bot-sub-1', 'bot-sub-1', bots)).toMatchObject({
      allowed: true,
      targetBotId: 'bot-sub-1',
      isSelf: true,
    })

    // Owner -> own direct sub-bots allowed
    expect(resolveOwnedTargetBot('bot-owner', 'bot-sub-1', bots)).toMatchObject({
      allowed: true,
      targetBotId: 'bot-sub-1',
      isSelf: false,
    })
    expect(resolveOwnedTargetBot('bot-owner', 'bot-sub-2', bots)).toMatchObject({
      allowed: true,
      targetBotId: 'bot-sub-2',
      isSelf: false,
    })

    // Sub-bot -> parent rejected
    const subToParent = resolveOwnedTargetBot('bot-sub-1', 'bot-owner', bots)
    expect(subToParent).toMatchObject({ allowed: false, code: 'access_denied' })
    if (!subToParent.allowed) expect(subToParent.reason).toContain('can only manage itself')

    // Sub-bot -> sibling rejected
    const subToSibling = resolveOwnedTargetBot('bot-sub-1', 'bot-sub-2', bots)
    expect(subToSibling).toMatchObject({ allowed: false, code: 'access_denied' })

    // Sub-bot -> visible external top-level peer rejected with access_denied (self-only management);
    // invisible foreign sub-bot rejected with generic not_found (zero leakage).
    const subToPeer = resolveOwnedTargetBot('bot-sub-1', 'bot-peer', bots)
    expect(subToPeer).toMatchObject({ allowed: false, code: 'access_denied' })
    if (!subToPeer.allowed) expect(subToPeer.reason).toContain('can only manage itself')
    const subToForeignSub = resolveOwnedTargetBot('bot-sub-1', 'bot-peer-sub', bots)
    expect(subToForeignSub).toMatchObject({ allowed: false, code: 'not_found' })
    if (!subToForeignSub.allowed) expect(subToForeignSub.reason).not.toContain('Peer Sub')

    // Peer top-level -> visible peer top-level rejected with access_denied; invisible foreign sub-bot rejected with generic not_found
    const ownerToPeer = resolveOwnedTargetBot('bot-owner', 'bot-peer', bots)
    expect(ownerToPeer).toMatchObject({ allowed: false, code: 'access_denied' })
    if (!ownerToPeer.allowed) {
      expect(ownerToPeer.reason).toContain('Sub One')
      expect(ownerToPeer.reason).toContain('bot-sub-1')
    }
    const ownerToForeignSub = resolveOwnedTargetBot('bot-owner', 'bot-peer-sub', bots)
    expect(ownerToForeignSub).toMatchObject({ allowed: false, code: 'not_found' })
    if (!ownerToForeignSub.allowed) expect(ownerToForeignSub.reason).not.toContain('Peer Sub')

    // Unknown target rejected with allowed targets hint
    const unknown = resolveOwnedTargetBot('bot-owner', 'bot-does-not-exist', bots)
    expect(unknown).toMatchObject({ allowed: false, code: 'not_found' })
    if (!unknown.allowed) {
      expect(unknown.reason).toContain('Sub One')
    }

    // Empty / invalid botId rejected
    expect(resolveOwnedTargetBot('bot-owner', '   ', bots)).toMatchObject({
      allowed: false,
      code: 'invalid_args',
    })
    expect(resolveOwnedTargetBot('bot-owner', 123, bots)).toMatchObject({
      allowed: false,
      code: 'invalid_args',
    })
  })
})

describe('update_bot registration, policy, validation, summary/input redaction, and MCP bridge', () => {
  it('registers update_bot under agent-management with exact policy flags and MCP bridge visibility', async () => {
    const registry = new BotToolRegistry()
    registerSubBotTools(registry, {
      createSubBot: async () => ({ ok: false, code: 'error', reason: 'unused' }),
      updateBot: async () => ({ ok: false, code: 'error', reason: 'unused' }),
      getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      listBots: async () => ({ ok: true, bots: [] }),
      stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })

    expect(BOT_SUB_BOT_TOOL_NAMES).toContain('update_bot')
    const entry = registry.get('update_bot')
    expect(entry).toMatchObject({
      name: 'update_bot',
      category: 'agent-management',
      scope: 'bot',
      approval: 'none',
      readOnlySafe: false,
      mutating: true,
      workflowEligible: false,
      botEligible: true,
    })
    expect(registry.evaluatePolicy('update_bot', {}, { botId: 'bot-a' })).toMatchObject({
      decision: 'allow',
      category: 'agent-management',
      effectiveApproval: 'none',
      mutating: true,
    })

    // Exposed over local MCP bridge for CLI-backed bots
    const bridge = createBotMcpBridgeServer()
    closeables.push(() => bridge.close())
    const binding = await bridge.registerSession({
      botId: 'bot-a',
      getBotName: () => 'Bot A',
      homeDir: await makeTempDir(),
      registry,
      getProfileIdentity: defaultBotProfileIdentity,
      emit: () => undefined,
    })
    const resp = await fetch(binding.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${binding.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const payload = (await resp.json()) as { result: { tools: Array<{ name: string }> } }
    expect(payload.result.tools.map((t) => t.name)).toContain('update_bot')
  })

  it('formats update_bot and target-aware toolSummary/toolInput without leaking avatarImagePath', () => {
    const summary = toolSummary('update_bot', {
      botId: 'bot-sub1',
      name: 'Release Bot',
      avatarEmoji: '🚀',
      avatarColor: 'green',
      avatarImagePath: '/Users/secret/private/photo.png',
    })
    expect(summary).toContain('[bot-sub1]')
    expect(summary).toContain('name="Release Bot"')
    expect(summary).toContain('avatarEmoji=🚀')
    expect(summary).toContain('avatarColor=green')
    expect(summary).toContain('avatarImage')
    expect(summary).not.toContain('/Users/secret')
    expect(summary).not.toContain('photo.png')

    const inputText = toolInput(
      'update_bot',
      {
        botId: 'bot-sub1',
        name: 'Release Bot',
        about: 'Handles releases.',
        avatarImagePath: '/Users/secret/private/photo.png',
      },
      summary,
    )
    expect(inputText).toBeDefined()
    expect(inputText).toContain('Target: bot-sub1')
    expect(inputText).toContain('Avatar image: (uploaded image)')
    expect(inputText).toContain('Handles releases.')
    expect(inputText).not.toContain('/Users/secret')
    expect(inputText).not.toContain('photo.png')

    // Target-aware tools keep exact unchanged output when botId is omitted, and prefix [botId] when present
    expect(toolSummary('list_rules', { query: 'deploy' })).toBe('deploy')
    expect(toolSummary('list_rules', { botId: 'bot-sub1', query: 'deploy' })).toBe('[bot-sub1] deploy')
    expect(toolSummary('update_rule', { id: 4, content: 'Prefer pnpm' })).toBe('#4: Prefer pnpm')
    expect(toolSummary('update_rule', { botId: 'bot-sub1', id: 4, content: 'Prefer pnpm' })).toBe(
      '[bot-sub1] #4: Prefer pnpm',
    )
    expect(toolSummary('add_skill', { name: 'check', description: 'Run checks' })).toBe('check: Run checks')
    expect(toolSummary('add_skill', { botId: 'bot-sub1', name: 'check', description: 'Run checks' })).toBe(
      '[bot-sub1] check: Run checks',
    )
    expect(toolSummary('list_routines', {})).toBe('')
    expect(toolSummary('list_routines', { botId: 'bot-sub1' })).toBe('[bot-sub1]')
    expect(toolSummary('create_workflow', { botId: 'bot-sub1', name: 'Sync' })).toBe('[bot-sub1] Sync')

    // AGENTS.md stays concise and never injects dynamic sub-bot lists
    const agentsMd = renderBotAgentsMd({
      id: 'bot-lead',
      name: 'Lead',
      createdAt: Date.now(),
      about: 'Leads work.',
      model: null,
      homeDir: '/tmp/lead',
    })
    expect(agentsMd).toContain('update_bot')
    expect(agentsMd).toContain('botId')
  })

  it('rejects empty patch, immutable/unknown/top-level-only fields, and mutually exclusive combinations before calling handler', async () => {
    let called = 0
    const [_, updateBotTool] = createSubBotTools({
      createSubBot: async () => ({ ok: false, code: 'error', reason: 'unused' }),
      updateBot: async () => {
        called++
        return { ok: false, code: 'error', reason: 'should not be called' }
      },
      getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      listBots: async () => ({ ok: true, bots: [] }),
      stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })
    const ctx = {
      botId: 'bot-owner',
      botName: 'Owner',
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }

    const invalidCases: Array<Record<string, unknown>> = [
      {},
      { botId: 'bot-sub' },
      { removeAvatarImage: false },
      { backend: 'cli-agent' },
      { harnessId: 'antigravity' },
      { parentBotId: null },
      { pinned: true },
      { groupId: 'grp-1' },
      { unknownField: 'nope' },
      { avatarImagePath: '/tmp/a.png', removeAvatarImage: true },
      { avatarImagePath: '/tmp/a.png', avatarKind: 'emoji' },
      { avatarKind: 'image', removeAvatarImage: true },
      { model: 'standin/alt-model', cliModel: 'gemini-2.5-pro' },
      { avatarColor: 'hot-pink' },
      { avatarEmoji: 'not-an-emoji-word' },
      { name: '   ' },
      { mcpServers: ['valid', '   '] },
    ]

    for (const args of invalidCases) {
      const res = await updateBotTool.handler(ctx, args)
      expect(res.isError, `Expected error for ${JSON.stringify(args)}`).toBe(true)
    }
    expect(called).toBe(0)

    // Abort signal honored before execution
    const controller = new AbortController()
    controller.abort()
    const abortedRes = await updateBotTool.handler({ ...ctx, signal: controller.signal }, { name: 'Renamed' })
    expect(abortedRes.isError).toBe(true)
    expect(abortedRes.text).toMatch(/aborted/i)
    expect(called).toBe(0)
  })
})

describe('update_bot full service integration (FR-1..FR-6, TR-2)', () => {
  it('supports owner->direct-sub-bot and self updates across all fields, avatar pipeline/cleanup, rename events, AGENTS.md, live reload, audit, metrics, and guards', async () => {
    const dataDir = await makeTempDir('opengit-updatebot-svc-')
    const imgDir = await makeTempDir('opengit-updatebot-imgs-')
    const img1Path = path.join(imgDir, 'secret-path-avatar1.png')
    const img2Path = path.join(imgDir, 'secret-path-avatar2.png')
    const svgPath = path.join(imgDir, 'bad.svg')
    await fs.writeFile(img1Path, TINY_PNG_BYTES)
    await fs.writeFile(img2Path, TINY_PNG_2_BYTES)
    await fs.writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')

    const listBroadcasts: AppEvents['bots:list'][] = []
    const teamBroadcasts: AppEvents['bots:team'][] = []
    const eventBus = createEventBus({ onLog: () => undefined })
    eventBus.subscribe('bot.list', (p) => {
      listBroadcasts.push(p)
    })
    eventBus.subscribe('bot.team', (p) => {
      teamBroadcasts.push(p)
    })

    const toolCallsToRun: Array<{
      botId: string
      calls: Array<{ name: string; args: Record<string, unknown> }>
      results: FakeToolResult[]
    }> = []

    const fake = createFakeBotBackend({
      async onPrompt({ sessionId, callTool, emit }) {
        const plan = toolCallsToRun.find((p) => p.botId === sessionId)
        if (plan) {
          toolCallsToRun.splice(toolCallsToRun.indexOf(plan), 1)
          for (const call of plan.calls) {
            plan.results.push(await callTool(call.name, call.args))
          }
        }
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
      },
    })

    const mcpConfigured = ['docs', 'github']
    const bots = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      eventBus,
      initialBotsSettings: {
        resumeCompactIdleMs: 60 * 60_000,
        resumeCompactMinTokens: 100_000,
        proactiveIdleCompact: true,
        recordAiExchanges: false,
        recordAiMetrics: true,
        messageMaxHops: 5,
        messageCollapseMaxLines: 30,
      },
      mcp: {
        async defaultServerNamesForNewBots() {
          return []
        },
        async list() {
          return {
            servers: mcpConfigured.map((name) => ({
              name,
              enabled: true,
              transport: 'stdio' as const,
              command: 'echo',
              args: [],
              defaultForNewBots: false,
              status: 'connected' as const,
              toolCount: 1,
              tools: [],
            })),
          } as never
        },
        async resolveBotMcpConfig(assignedNames: string[]) {
          const servers: Record<string, unknown> = {}
          for (const name of assignedNames) servers[name] = { command: 'echo' }
          return {
            servers: servers as never,
            assignedEnabledNames: [...assignedNames],
            errors: [],
          }
        },
      } as never,
    })
    closeables.push(() => bots.shutdown())
    await bots.ready

    const owner = await bots.api.create({ name: 'Channel Owner', about: 'Coordinates sub-bots.' })
    const subPi = await bots.api.create({
      name: 'Pi Worker',
      about: 'Initial Pi worker.',
      parentBotId: owner.id,
      avatarColor: 'blue',
      avatarEmoji: '🤖',
    })
    const subCli = await bots.api.create({
      name: 'CLI Worker',
      about: 'Initial CLI worker.',
      parentBotId: owner.id,
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    const peer = await bots.api.create({ name: 'Peer Bot', about: 'Peer.' })
    const foreignSub = await bots.api.create({ name: 'Foreign Sub', about: 'Other channel.', parentBotId: peer.id })

    // Prime subPi live session so we verify live model/reasoning/MCP reload!
    await promptAndWaitForSettled(bots, eventBus, subPi.id, 'Hello subPi')

    // 1. Owner updates Pi sub-bot: name, about, emoji, color, image, model, reasoningEffort, mcpServers
    const ownerResults: FakeToolResult[] = []
    toolCallsToRun.push({
      botId: owner.id,
      calls: [
        {
          name: 'update_bot',
          args: {
            botId: subPi.id,
            name: 'Pi Specialist',
            about: 'Updated Pi specialist.',
            avatarEmoji: '🛡️',
            avatarColor: 'green',
            avatarImagePath: img1Path,
            model: 'standin/alt-model',
            reasoningEffort: 'high',
            mcpServers: ['docs'],
          },
        },
        // Replace avatar image with img2Path and verify superseded file cleanup
        {
          name: 'update_bot',
          args: {
            botId: subPi.id,
            avatarImagePath: img2Path,
          },
        },
        // Update CLI sub-bot cliModel + cliReasoningEffort + about
        {
          name: 'update_bot',
          args: {
            botId: subCli.id,
            cliModel: 'gemini-2.5-pro',
            cliReasoningEffort: 'high',
            about: 'Updated CLI specialist.',
          },
        },
        // Backend mismatch errors (must NOT mutate!)
        {
          name: 'update_bot',
          args: { botId: subCli.id, model: 'standin/alt-model' },
        },
        {
          name: 'update_bot',
          args: { botId: subCli.id, mcpServers: ['docs'] },
        },
        {
          name: 'update_bot',
          args: { botId: subPi.id, cliModel: 'gemini-2.5-pro' },
        },
        // Invalid SVG image fails without changing subPi avatar
        {
          name: 'update_bot',
          args: { botId: subPi.id, avatarImagePath: svgPath },
        },
        // Unknown MCP server fails without mutating
        {
          name: 'update_bot',
          args: { botId: subPi.id, mcpServers: ['nonexistent-mcp'] },
        },
        // Unauthorized targets blocked by policy!
        {
          name: 'update_bot',
          args: { botId: peer.id, name: 'Hijacked Peer' },
        },
        {
          name: 'update_bot',
          args: { botId: foreignSub.id, name: 'Hijacked Foreign' },
        },
      ],
      results: ownerResults,
    })

    const ownerSettled = await promptAndWaitForSettled(bots, eventBus, owner.id, 'Update my sub-bots')
    expect(ownerSettled.aborted).toBe(false)
    expect(ownerResults).toHaveLength(10)

    expect(ownerResults[0].isError).toBe(false)
    expect(ownerResults[0].text).toContain('Pi Specialist')
    expect(ownerResults[0].text).not.toContain('secret-path-avatar1.png')
    expect(ownerResults[1].isError).toBe(false)
    expect(ownerResults[2].isError).toBe(false)

    // Errors / denials
    expect(ownerResults[3].isError).toBe(true)
    expect(ownerResults[4].isError).toBe(true)
    expect(ownerResults[5].isError).toBe(true)
    expect(ownerResults[6].isError).toBe(true)
    expect(ownerResults[7].isError).toBe(true)
    expect(ownerResults[8].isError).toBe(true)
    expect(ownerResults[8].blocked).toBe(true)
    expect(ownerResults[9].isError).toBe(true)
    expect(ownerResults[9].blocked).toBe(true)

    // Verify DB state for subPi
    const db = bots.getDb()!
    const refreshedPi = db.getBot(subPi.id)!
    expect(refreshedPi.name).toBe('Pi Specialist')
    expect(refreshedPi.about).toBe('Updated Pi specialist.')
    expect(refreshedPi.avatarEmoji).toBe('🛡️')
    expect(refreshedPi.avatarColor).toBe('green')
    expect(refreshedPi.avatarKind).toBe('image')
    expect(refreshedPi.avatarImageVersion).toBeTruthy()
    expect(refreshedPi.model).toEqual({ provider: 'standin', id: 'alt-model' })
    expect(refreshedPi.reasoningEffort).toBe('high')
    expect(refreshedPi.mcpServers).toEqual(['docs'])
    expect(refreshedPi.backend).toBe('pi')
    expect(refreshedPi.parentBotId).toBe(owner.id)

    // Verify ONLY the latest avatar image file exists under <subPiHome>/avatar/ (superseded deleted!)
    const avatarDir = path.join(subPi.homeDir, BOT_AVATAR_DIR_NAME)
    const avatarFiles = await fs.readdir(avatarDir)
    expect(avatarFiles).toHaveLength(1)
    expect(avatarFiles[0]).toContain(refreshedPi.avatarImageVersion!)

    // Verify AGENTS.md refreshed on disk for both subPi and subCli
    const subPiAgentsMd = await fs.readFile(path.join(subPi.homeDir, 'AGENTS.md'), 'utf8')
    expect(subPiAgentsMd).toContain('name: Pi Specialist')
    expect(subPiAgentsMd).toContain('Updated Pi specialist.')
    expect(subPiAgentsMd).toContain('alt-model')
    const subCliAgentsMd = await fs.readFile(path.join(subCli.homeDir, 'AGENTS.md'), 'utf8')
    expect(subCliAgentsMd).toContain('Updated CLI specialist.')
    expect(subCliAgentsMd).toContain('gemini-2.5-pro')

    // Verify bot.renamed team event emitted
    expect(
      teamBroadcasts.some(
        (ev) =>
          ev.teamId === owner.id &&
          ev.event.type === 'bot.renamed' &&
          ev.event.payload.botId === subPi.id &&
          ev.event.payload.previousName === 'Pi Worker' &&
          ev.event.payload.newName === 'Pi Specialist',
      ),
    ).toBe(true)

    // Verify live Pi session got model, reasoning, context files, and MCP reload!
    expect(fake.setModelCalls).toContainEqual({ sessionId: subPi.id, provider: 'standin', id: 'alt-model' })
    expect(fake.setReasoningCalls).toContainEqual({ sessionId: subPi.id, effort: 'high' })
    expect(fake.reloadMcpCalls.some((c) => c.sessionId === subPi.id && c.servers.includes('docs'))).toBe(true)
    expect(fake.contextFileUpdates.some((c) => c.sessionId === subPi.id)).toBe(true)

    // Verify peer and foreign sub untouched
    expect(db.getBot(peer.id)?.name).toBe('Peer Bot')
    expect(db.getBot(foreignSub.id)?.name).toBe('Foreign Sub')

    // Verify NO avatarImagePath or base64 leaked into SQLite bot_messages or activity log
    const ownerMessages = db.listMessages(owner.id)
    for (const msg of ownerMessages) {
      expect(msg.payload).not.toContain('secret-path-avatar1.png')
      expect(msg.payload).not.toContain('secret-path-avatar2.png')
      expect(msg.payload).not.toContain(TINY_PNG_BYTES.toString('base64'))
    }
    const botActivity = activityLog('bot')
    const updateEntries = botActivity.filter((e) => e.label.includes('Update bot') && e.ok)
    expect(updateEntries.length).toBeGreaterThanOrEqual(3)
    expect(updateEntries[0].botId).toBe(owner.id)
    expect(updateEntries.some((e) => e.detail.includes(subPi.id) && e.detail.includes('name'))).toBe(true)
    for (const entry of botActivity) {
      expect(entry.detail).not.toContain('secret-path-avatar')
    }

    // Verify tool metrics recorded update_bot as mutating under calling bot (owner), including ok, error, and blocked counts!
    const nowTs = Date.now()
    const toolsDash = await bots.api.getToolsMetricsDashboard({
      from: nowTs - 60_000,
      to: nowTs + 60_000,
      botIds: [owner.id],
    })
    const updateBotMetric = toolsDash.tools.find((t) => t.toolName === 'update_bot')
    expect(updateBotMetric).toBeDefined()
    expect(updateBotMetric?.mutating).toBe(true)
    expect(updateBotMetric?.okCount).toBe(3)
    expect(updateBotMetric?.errorCount).toBe(5)
    expect(updateBotMetric?.blockedCount).toBe(2)

    // 2. Sub-bot self-updates its own appearance (removeAvatarImage reverts to retained emoji + color) & cannot update parent/sibling
    const subResults: FakeToolResult[] = []
    toolCallsToRun.push({
      botId: subPi.id,
      calls: [
        // Self-update while busy: changes model + removes avatar image -> defers model sync until settle!
        {
          name: 'update_bot',
          args: {
            removeAvatarImage: true,
            avatarColor: 'purple',
            model: 'standin/stand-in',
            reasoningEffort: 'low',
          },
        },
        // Sub-bot targeting parent -> rejected
        { name: 'update_bot', args: { botId: owner.id, name: 'Mutiny' } },
        // Sub-bot targeting sibling -> rejected
        { name: 'update_bot', args: { botId: subCli.id, name: 'Sibling Hijack' } },
      ],
      results: subResults,
    })

    const prevSetModelCount = fake.setModelCalls.length
    const prevSetReasoningCount = fake.setReasoningCalls.length
    const subSettled = await promptAndWaitForSettled(bots, eventBus, subPi.id, 'Self update please')
    expect(subSettled.aborted).toBe(false)
    expect(subResults).toHaveLength(3)
    await waitFor(
      () =>
        fake.setModelCalls.length > prevSetModelCount &&
        fake.setReasoningCalls.length > prevSetReasoningCount,
      5_000,
      'deferred post-turn model and reasoning sync',
    )

    expect(subResults[0].isError).toBe(false)
    expect(subResults[1].isError).toBe(true)
    expect(subResults[1].blocked).toBe(true)
    expect(subResults[2].isError).toBe(true)
    expect(subResults[2].blocked).toBe(true)

    const afterSelf = db.getBot(subPi.id)!
    expect(afterSelf.avatarKind).toBe('emoji')
    expect(afterSelf.avatarImageVersion).toBeNull()
    expect(afterSelf.avatarEmoji).toBe('🛡️')
    expect(afterSelf.avatarColor).toBe('purple')
    expect(afterSelf.model).toEqual({ provider: 'standin', id: 'stand-in' })
    expect(afterSelf.reasoningEffort).toBe('low')
    expect(existsSync(avatarDir)).toBe(false)
    // Deferred post-turn model & reasoning sync applied cleanly on settle!
    expect(fake.setModelCalls.slice(prevSetModelCount)).toContainEqual({
      sessionId: subPi.id,
      provider: 'standin',
      id: 'stand-in',
    })
    expect(fake.setReasoningCalls.at(-1)).toEqual({ sessionId: subPi.id, effort: 'low' })
    expect(db.getBot(owner.id)?.name).toBe('Channel Owner')
    expect(db.getBot(subCli.id)?.name).toBe('CLI Worker')
    expect(listBroadcasts.length).toBeGreaterThan(0)
  })

  it('waits for settled turns and preserves all sequential update_bot results when avatar processing is slow', async () => {
    const dataDir = await makeTempDir('opengit-updatebot-slow-')
    const imgDir = await makeTempDir('opengit-updatebot-slow-imgs-')
    const imgPath = path.join(imgDir, 'avatar.png')
    const svgPath = path.join(imgDir, 'bad.svg')
    await fs.writeFile(imgPath, TINY_PNG_BYTES)
    await fs.writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')

    const eventBus = createEventBus({ onLog: () => undefined })
    const ownerResults: FakeToolResult[] = []
    const plannedCalls: Array<{ name: string; args: Record<string, unknown> }> = []

    const fake = createFakeBotBackend({
      async onPrompt({ sessionId, callTool, emit }) {
        if (sessionId === owner.id) {
          for (const call of plannedCalls) {
            ownerResults.push(await callTool(call.name, call.args))
          }
        }
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
      },
    })

    const bots = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      eventBus,
      avatarImageProcessor: async (rawBytes) => {
        // Exceed the former 50ms fixed sleep to ensure slow I/O/avatar work never drops trailing tool results.
        await new Promise((r) => setTimeout(r, 75))
        if (rawBytes.toString('utf8').includes('<svg')) {
          throw new Error('SVG avatar images are not supported.')
        }
        return {
          bytes: TINY_PNG_BYTES,
          ext: '.png',
          mimeType: 'image/png',
          width: 1,
          height: 1,
        }
      },
    })
    closeables.push(() => bots.shutdown())
    await bots.ready

    const owner = await bots.api.create({ name: 'Slow Owner', about: 'Owner' })
    const sub = await bots.api.create({ name: 'Slow Sub', about: 'Sub', parentBotId: owner.id })
    const peer = await bots.api.create({ name: 'Slow Peer', about: 'Peer' })

    plannedCalls.push(
      { name: 'update_bot', args: { botId: sub.id, avatarImagePath: imgPath } },
      { name: 'update_bot', args: { botId: sub.id, avatarImagePath: svgPath } },
      { name: 'update_bot', args: { botId: peer.id, name: 'Blocked Peer' } },
    )

    const settled = await promptAndWaitForSettled(bots, eventBus, owner.id, 'Run slow updates')
    expect(settled.aborted).toBe(false)
    expect(ownerResults).toHaveLength(3)
    expect(ownerResults[0].isError).toBe(false)
    expect(ownerResults[1].isError).toBe(true)
    expect(ownerResults[2].isError).toBe(true)
    expect(ownerResults[2].blocked).toBe(true)
  })

  it('rejects update_bot cleanly when Bots DB is degraded', async () => {
    const dataDir = await makeTempDir('opengit-degraded-update-')
    // Corrupt bots.sqlite so service boots in degraded mode
    await fs.writeFile(path.join(dataDir, 'bots.sqlite'), 'not a valid sqlite file', 'utf8')
    const fake = createFakeBotBackend({})
    const bots = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
    })
    closeables.push(() => bots.shutdown())
    await bots.ready

    const list = await bots.api.list()
    expect(list.degraded).toBeTruthy()
    await expect(bots.api.update('bot-any', { name: 'Blocked' })).rejects.toThrow()
  })
})

describe('Target-scoped rules, skills (#182), attachments, routines, and workflows (FR-7..FR-11, TR-3)', () => {
  it('supports owner-scoped rules, skills (with #182 collision/library guards), sourceMessageId validation, and attachments', async () => {
    const dir = await makeTempDir('opengit-owner-knowledge-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    const ownerHome = path.join(dir, 'bots', 'bot-owner')
    const subHome = path.join(dir, 'bots', 'bot-sub')
    const peerHome = path.join(dir, 'bots', 'bot-peer')
    await fs.mkdir(ownerHome, { recursive: true })
    await fs.mkdir(subHome, { recursive: true })
    await fs.mkdir(peerHome, { recursive: true })

    const seedBot = (targetDb: typeof db, id: string, name: string, parentBotId: string | null = null) =>
      targetDb.insertBot({
        id,
        name,
        parentBotId,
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
        idleCompactionAnchorAt: null,
        unread: 0,
      })

    seedBot(db, 'bot-owner', 'Owner')
    seedBot(db, 'bot-sub', 'Sub', 'bot-owner')
    seedBot(db, 'bot-peer', 'Peer')

    const ownerMsgId = db.insertMessage('bot-owner', { kind: 'user', text: 'Owner msg' }, 2000)
    const subMsgId = db.insertMessage('bot-sub', { kind: 'user', text: 'Sub msg' }, 2001)

    const knowledgeChanges: Array<{ botId: string; kind: string }> = []
    const stagedCalls: Array<{ botId: string; count: number; isSelf?: boolean }> = []
    const addedAttachments: string[] = []
    const deletedAttachments: string[] = []

    const registry = new BotToolRegistry()
    registerRetrievalBotTools(registry, {
      getDb: () => db,
      onKnowledgeChanged: (botId, kind) => {
        knowledgeChanges.push({ botId, kind })
      },
    })
    registerAttachmentBotTools(registry, {
      getDb: () => db,
      getHomeDir: (botId) => path.join(dir, 'bots', botId ?? 'bot-owner'),
      activeModelSupportsImages: () => true,
      stageAttachments: (botId, staged, meta) => {
        stagedCalls.push({ botId, count: staged.length, isSelf: meta?.isSelf })
      },
      onAttachmentAdded: (rec) => addedAttachments.push(`${rec.botId}:${rec.id}`),
      onAttachmentDeleted: (rec) => deletedAttachments.push(`${rec.botId}:${rec.id}`),
    })

    const ownerCtx = {
      botId: 'bot-owner',
      botName: 'Owner',
      homeDir: ownerHome,
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }
    const subCtx = {
      botId: 'bot-sub',
      botName: 'Sub',
      homeDir: subHome,
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }

    // 1. Rules: add_rule defaults sourceMessageId to TARGET bot's transcript (subMsg.id), not owner's!
    const addedRule = await registry.executeTool(
      'add_rule',
      { botId: 'bot-sub', content: 'Always verify checksums.' },
      ownerCtx,
    )
    expect(addedRule.isError).toBeUndefined()
    const ruleId = (addedRule.details as { rule: { id: number; sourceMessageId: number | null } }).rule.id
    expect((addedRule.details as { rule: { sourceMessageId: number | null } }).rule.sourceMessageId).toBe(subMsgId)
    expect(knowledgeChanges).toContainEqual({ botId: 'bot-sub', kind: 'rule' })

    // Explicit sourceMessageId belonging to caller (owner) instead of target (sub) is rejected!
    const badSourceRule = await registry.executeTool(
      'add_rule',
      { botId: 'bot-sub', content: 'Foreign source', sourceMessageId: ownerMsgId },
      ownerCtx,
    )
    expect(badSourceRule.isError).toBe(true)

    // list_rules, update_rule (#183), remove_rule on sub-bot
    const listedRules = await registry.executeTool('list_rules', { botId: 'bot-sub' }, ownerCtx)
    expect(listedRules.isError).toBeUndefined()
    expect(listedRules.text).toContain('Always verify checksums.')

    const updatedRule = await registry.executeTool(
      'update_rule',
      { botId: 'bot-sub', id: ruleId, content: 'Always verify SHA-256 checksums.' },
      ownerCtx,
    )
    expect(updatedRule.isError).toBeUndefined()
    expect(db.listKnowledge('bot-sub', { kind: 'rule' })[0].content).toBe('Always verify SHA-256 checksums.')
    // Activity log attributes caller (bot-owner) and target (bot-sub)
    expect(
      activityLog('bot').some((e) => e.botId === 'bot-owner' && e.detail.includes('bot-sub') && e.label.includes('Update rule')),
    ).toBe(true)

    // Unauthorized rule access (sub -> parent, owner -> peer) rejected
    expect((await registry.executeTool('list_rules', { botId: 'bot-owner' }, subCtx)).isError).toBe(true)
    expect((await registry.executeTool('add_rule', { botId: 'bot-peer', content: 'Nope' }, ownerCtx)).isError).toBe(true)

    const removedRule = await registry.executeTool('remove_rule', { botId: 'bot-sub', id: ruleId }, ownerCtx)
    expect(removedRule.isError).toBeUndefined()
    expect(db.listKnowledge('bot-sub', { kind: 'rule' })).toHaveLength(0)

    // 2. Attachments + Skills (#182 collision & library guards) on target sub-bot
    const sampleFile = path.join(dir, 'runbook.txt')
    await fs.writeFile(sampleFile, 'Check logs carefully.\n', 'utf8')
    const ownerFile = path.join(dir, 'owner-only.txt')
    await fs.writeFile(ownerFile, 'Owner private file.\n', 'utf8')

    // Add attachment to owner and to sub-bot
    const ownerAtt = await registry.executeTool('bot_attachment_add', { path: ownerFile }, ownerCtx)
    const ownerAttId = (ownerAtt.details as { attachmentId: string }).attachmentId

    const subAtt = await registry.executeTool(
      'bot_attachment_add',
      { botId: 'bot-sub', path: sampleFile },
      ownerCtx,
    )
    expect(subAtt.isError).toBeUndefined()
    const subAttId = (subAtt.details as { attachmentId: string }).attachmentId
    expect(addedAttachments).toContain(`bot-sub:${subAttId}`)

    // bot_read_attachment reads sub-bot's attachment; rejects owner's attachment when targeting sub-bot
    const readSubAtt = await registry.executeTool(
      'bot_read_attachment',
      { botId: 'bot-sub', attachmentId: subAttId },
      ownerCtx,
    )
    expect(readSubAtt.isError).toBeUndefined()
    expect(readSubAtt.text).toContain('runbook.txt')

    const readWrongOwnerAtt = await registry.executeTool(
      'bot_read_attachment',
      { botId: 'bot-sub', attachmentId: ownerAttId },
      ownerCtx,
    )
    expect(readWrongOwnerAtt.isError).toBe(true)

    // bot_attach_files targeting sub-bot uses sub-bot's store and stages for sub-bot
    const staged = await registry.executeTool(
      'bot_attach_files',
      { botId: 'bot-sub', attachments: [{ attachmentId: subAttId }] },
      ownerCtx,
    )
    expect(staged.isError).toBeUndefined()
    expect(stagedCalls).toContainEqual({ botId: 'bot-sub', count: 1, isSelf: false })

    // Create a profile Skill Library skill included in all bots (#182) to verify collision & read-only protection on target sub-bot
    const libSkill = db.skillLibrary.upsertProfileSkill({
      name: 'shared-lib-skill',
      description: 'Profile shared skill.',
      content: '# Shared\n\nFollow standard steps.',
      includeInAllBots: true,
    }).skill
    expect(libSkill.id).toBeGreaterThan(0)

    // Owner lists sub-bot's effective skills -> includes shared-lib-skill
    const subSkillsBefore = await registry.executeTool('list_skills', { botId: 'bot-sub' }, ownerCtx)
    expect(subSkillsBefore.isError).toBeUndefined()
    expect(subSkillsBefore.text).toContain('shared-lib-skill')

    // Collision with target sub-bot's included Skill Library skill is blocked!
    const colliding = await registry.executeTool(
      'add_skill',
      { botId: 'bot-sub', name: 'shared-lib-skill', description: 'Clash', content: 'Clash body' },
      ownerCtx,
    )
    expect(colliding.isError).toBe(true)

    // Linking wrong-bot attachment (ownerAttId) or library handle (libatt:1) into sub-bot skill is blocked!
    expect(
      (
        await registry.executeTool(
          'add_skill',
          { botId: 'bot-sub', name: 'ops-check', description: 'Ops', content: 'Steps', attachmentIds: [ownerAttId] },
          ownerCtx,
        )
      ).isError,
    ).toBe(true)
    expect(
      (
        await registry.executeTool(
          'add_skill',
          { botId: 'bot-sub', name: 'ops-check', description: 'Ops', content: 'Steps', attachmentIds: ['libatt:1'] },
          ownerCtx,
        )
      ).isError,
    ).toBe(true)

    // Linking sub-bot's unattached attachment succeeds!
    const addedSkill = await registry.executeTool(
      'add_skill',
      {
        botId: 'bot-sub',
        name: 'ops-check',
        description: 'Run ops checklist.',
        content: '# Ops\n\nVerify health.',
        attachmentIds: [subAttId],
      },
      ownerCtx,
    )
    expect(addedSkill.isError).toBeUndefined()
    expect((addedSkill.details as { skill: { sourceMessageId: number | null } }).skill.sourceMessageId).toBe(subMsgId)

    const fetchedSkill = await registry.executeTool('get_skill', { botId: 'bot-sub', name: 'ops-check' }, ownerCtx)
    expect(fetchedSkill.isError).toBeUndefined()
    expect(fetchedSkill.text).toContain('runbook.txt')

    // Removing profile Skill Library skill via remove_skill on sub-bot is rejected
    expect(
      (await registry.executeTool('remove_skill', { botId: 'bot-sub', name: 'shared-lib-skill' }, ownerCtx)).isError,
    ).toBe(true)

    // Removing sub-bot's local skill cascades its attachment
    const removedSkill = await registry.executeTool('remove_skill', { botId: 'bot-sub', name: 'ops-check' }, ownerCtx)
    expect(removedSkill.isError).toBeUndefined()
    expect(db.getAttachment('bot-sub', subAttId)).toBeNull()

    // bot_attachment_delete on sub-bot deletes sub-bot attachment and rejects unauthorized targets
    const extraAtt = await registry.executeTool('bot_attachment_add', { botId: 'bot-sub', path: sampleFile }, ownerCtx)
    const extraAttId = (extraAtt.details as { attachmentId: string }).attachmentId
    expect((await registry.executeTool('bot_attachment_delete', { botId: 'bot-owner', attachmentId: ownerAttId }, subCtx)).isError).toBe(true)
    const delRes = await registry.executeTool(
      'bot_attachment_delete',
      { botId: 'bot-sub', attachmentId: extraAttId },
      ownerCtx,
    )
    expect(delRes.isError).toBeUndefined()
    expect(deletedAttachments).toContain(`bot-sub:${extraAttId}`)
  })

  it('supports owner-scoped routines (complete_routine stays strictly self-only) and workflows (ownerBotId/runAsBotId locked to target)', async () => {
    const dir = await makeTempDir('opengit-owner-rtn-wf-')
    const botsDb = openBotsDb(path.join(dir, 'bots.sqlite'))
    const opengitDb = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    closeables.push(() => botsDb.close())
    closeables.push(() => opengitDb.close())

    const seedBot = (id: string, name: string, parentBotId: string | null = null) =>
      botsDb.insertBot({
        id,
        name,
        parentBotId,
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
        idleCompactionAnchorAt: null,
        unread: 0,
      })
    seedBot('bot-owner', 'Owner')
    seedBot('bot-sub', 'Sub', 'bot-owner')
    seedBot('bot-peer', 'Peer')

    const eventBus = createEventBus({ db: opengitDb.rawDb, onLog: () => undefined })
    eventBus.start()
    closeables.push(() => eventBus.dispose())
    const queues = createQueuesService({ db: opengitDb.rawDb, eventBus })
    const jobs = createJobsService({ db: opengitDb.rawDb, eventBus })
    const catalog = new BotToolRegistry()

    const routineTriggers: Array<{ botId: string; routineId: string; runId: string }> = []
    const routines = createRoutineService({
      getDb: () => botsDb,
      jobs,
      bots: {
        deliverRoutineTrigger: async (input) => {
          routineTriggers.push({ botId: input.botId, routineId: input.routineId, runId: input.runId })
          return { status: 'dispatched' }
        },
        hasQueuedRoutinePrompt: () => false,
        getBotName: (botId) => botsDb.getBot(botId)?.name ?? null,
      },
      getTimezone: () => 'UTC',
      eventBus,
    })
    routines.registerTools(catalog)

    const workflows = createWorkflowsService({
      db: opengitDb.rawDb,
      queues,
      jobs,
      events: eventBus,
      toolCatalog: catalog,
      getProfileIdentity: defaultBotProfileIdentity,
      resolveBotContext: (botId) => {
        const b = botsDb.getBot(botId)
        return b ? { botId: b.id, botName: b.name, homeDir: path.join(dir, 'bots', b.id) } : null
      },
    })
    registerWorkflowBotTools(catalog, {
      getService: () => workflows,
      listBots: () => botsDb.listBots(),
    })
    workflows.register()
    jobs.start()
    queues.start()
    closeables.push(() => jobs.shutdown())
    closeables.push(() => queues.shutdown())

    const ownerCtx = {
      botId: 'bot-owner',
      botName: 'Owner',
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }
    const subCtx = {
      botId: 'bot-sub',
      botName: 'Sub',
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => undefined,
    }

    // ---- Routines ----
    const createdRtn = await catalog.executeTool(
      'create_routine',
      {
        botId: 'bot-sub',
        name: 'Morning Health Check',
        instructions: 'Inspect status and report failures.',
        schedule: { kind: 'cron', expression: '0 9 * * *' },
      },
      ownerCtx,
    )
    expect(createdRtn.isError).toBeUndefined()
    const routineId = (createdRtn.details as { routine: { id: string; botId: string } }).routine.id
    expect((createdRtn.details as { routine: { botId: string } }).routine.botId).toBe('bot-sub')

    // list_routines & get_routine & update_routine & set_routine_enabled & run_routine_now
    const listedRtns = await catalog.executeTool('list_routines', { botId: 'bot-sub' }, ownerCtx)
    expect(listedRtns.text).toContain('Morning Health Check')
    expect((await catalog.executeTool('get_routine', { botId: 'bot-sub', routineId }, ownerCtx)).text).toContain(
      'Inspect status',
    )
    const updatedRtn = await catalog.executeTool(
      'update_routine',
      { botId: 'bot-sub', routineId, name: 'Daily Health Check' },
      ownerCtx,
    )
    expect(updatedRtn.isError).toBeUndefined()
    expect((await catalog.executeTool('set_routine_enabled', { botId: 'bot-sub', routineId, enabled: false }, ownerCtx)).isError).toBeUndefined()
    expect((await catalog.executeTool('set_routine_enabled', { botId: 'bot-sub', routineId, enabled: true }, ownerCtx)).isError).toBeUndefined()

    const manualRun = await catalog.executeTool('run_routine_now', { botId: 'bot-sub', routineId }, ownerCtx)
    expect(manualRun.isError).toBeUndefined()
    const runId = (manualRun.details as { run: { id: string } }).run.id
    expect(routineTriggers).toContainEqual({ botId: 'bot-sub', routineId, runId })

    // complete_routine is strictly self-only! Owner cannot complete sub-bot's active run even with botId
    const ownerComplete = await catalog.executeTool(
      'complete_routine',
      { botId: 'bot-sub', routineId, runId, outcome: 'success' },
      ownerCtx,
    )
    expect(ownerComplete.isError).toBe(true)
    // Sub-bot itself CAN complete its own active run!
    const subComplete = await catalog.executeTool(
      'complete_routine',
      { routineId, runId, outcome: 'success', summary: 'All healthy' },
      subCtx,
    )
    expect(subComplete.isError).toBeUndefined()

    // Unauthorized routine target rejected with zero side effects
    const unauthRtn = await catalog.executeTool(
      'create_routine',
      {
        botId: 'bot-peer',
        name: 'Unauthorized',
        instructions: 'Should fail.',
        schedule: { kind: 'cron', expression: '0 9 * * *' },
      },
      ownerCtx,
    )
    expect(unauthRtn.isError).toBe(true)
    expect(botsDb.listRoutinesForBot('bot-peer')).toHaveLength(0)

    const subToOwnerRtn = await catalog.executeTool('list_routines', { botId: 'bot-owner' }, subCtx)
    expect(subToOwnerRtn.isError).toBe(true)

    expect((await catalog.executeTool('delete_routine', { botId: 'bot-sub', routineId }, ownerCtx)).isError).toBeUndefined()
    expect(botsDb.listRoutinesForBot('bot-sub')).toHaveLength(0)

    // ---- Workflows ----
    const createdWf = await catalog.executeTool(
      'create_workflow',
      {
        botId: 'bot-sub',
        name: 'Sub Echo Workflow',
        description: 'Echoes input for sub-bot.',
        code: 'return { echoed: input.msg, ok: true };',
        permissions: ['opengit-read:*'],
      },
      ownerCtx,
    )
    expect(createdWf.isError).toBeUndefined()
    const wf = (createdWf.details as { workflow: { id: string; ownerBotId: string; runAsBotId: string; enabled: boolean } }).workflow
    expect(wf.ownerBotId).toBe('bot-sub')
    expect(wf.runAsBotId).toBe('bot-sub')
    expect(wf.enabled).toBe(false)

    // Rejects mismatched runAsBotId when targeting sub-bot
    const badRunAs = await catalog.executeTool(
      'create_workflow',
      {
        botId: 'bot-sub',
        name: 'Bad RunAs',
        description: 'Should fail.',
        code: 'return 1;',
        runAsBotId: 'bot-owner',
      },
      ownerCtx,
    )
    expect(badRunAs.isError).toBe(true)

    // list_workflows, get_workflow, update_workflow, run_workflow (wait: true), list_durable_workflow_runs, get_workflow_run, wait_for_workflow_run, actions
    const listedWfs = await catalog.executeTool('list_workflows', { botId: 'bot-sub' }, ownerCtx)
    expect(listedWfs.text).toContain('Sub Echo Workflow')
    expect((await catalog.executeTool('get_workflow', { botId: 'bot-sub', id: wf.id }, ownerCtx)).text).toContain(
      'Echoes input',
    )

    const updatedWf = await catalog.executeTool(
      'update_workflow',
      { botId: 'bot-sub', id: wf.id, description: 'Updated echo description.' },
      ownerCtx,
    )
    expect(updatedWf.isError).toBeUndefined()

    const ranWf = await catalog.executeTool(
      'run_workflow',
      { botId: 'bot-sub', workflowId: wf.id, input: { msg: 'hi-sub' }, wait: true, timeoutMs: 5000 },
      ownerCtx,
    )
    expect(ranWf.isError).toBeUndefined()
    const wfRunId = (ranWf.details as { run: { id: string; status: string; runAsBotId: string } }).run.id
    expect((ranWf.details as { run: { status: string } }).run.status).toBe('succeeded')
    expect((ranWf.details as { run: { runAsBotId: string } }).run.runAsBotId).toBe('bot-sub')

    expect((await catalog.executeTool('list_durable_workflow_runs', { botId: 'bot-sub', workflowId: wf.id }, ownerCtx)).text).toContain(wfRunId)
    expect((await catalog.executeTool('get_workflow_run', { botId: 'bot-sub', runId: wfRunId }, ownerCtx)).text).toContain('hi-sub')
    expect((await catalog.executeTool('wait_for_workflow_run', { botId: 'bot-sub', runId: wfRunId, timeoutMs: 500 }, ownerCtx)).isError).toBeUndefined()
    expect((await catalog.executeTool('cancel_workflow_run', { botId: 'bot-sub', runId: wfRunId }, ownerCtx)).isError).toBeUndefined()

    const createdAction = await catalog.executeTool(
      'create_workflow_action',
      { botId: 'bot-sub', name: 'Run Sub Echo', placement: 'issue.context-menu', workflowId: wf.id },
      ownerCtx,
    )
    expect(createdAction.isError).toBeUndefined()
    expect((await catalog.executeTool('list_workflow_actions', { botId: 'bot-sub', workflowId: wf.id }, ownerCtx)).text).toContain('Run Sub Echo')

    // Unauthorized workflow access rejected (peer & sub->parent)
    expect((await catalog.executeTool('list_workflows', { botId: 'bot-peer' }, ownerCtx)).isError).toBe(true)
    expect((await catalog.executeTool('list_workflows', { botId: 'bot-owner' }, subCtx)).isError).toBe(true)

    // Sub-bot self-service still works unchanged (omitting botId)
    const subOwnList = await catalog.executeTool('list_workflows', {}, subCtx)
    expect(subOwnList.isError).toBeUndefined()
    expect(subOwnList.text).toContain('Sub Echo Workflow')

    // Delete sub-bot workflow as owner
    const deletedWf = await catalog.executeTool('delete_workflow', { botId: 'bot-sub', id: wf.id }, ownerCtx)
    expect(deletedWf.isError).toBeUndefined()
    expect(await workflows.api.get(wf.id)).toBeNull()
  })
})
