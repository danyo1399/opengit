import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyAgentChatEvent, EMPTY_TRANSCRIPT, toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  formatOriginPrompt,
  parseMessageChain,
  parseMessageOrigin,
  renderBotAgentsMd,
  renderBotPersonaPrompt,
} from '../src/shared/bots'
import { BotCompletionTracker } from '../src/shared/notifications'
import type { AppEvents } from '../src/shared/types'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { BotCommunicationGuard, createMessageBotTool } from '../src/main/botCommunication'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-comm-unit-'): Promise<string> {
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
  images: false,
}

function createFakeBotBackend(options: {
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    personaPrompt: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, args: Record<string, unknown>, toolCallId?: string) => Promise<{ text: string; blocked?: boolean; isError?: boolean }>
  }) => Promise<void> | void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const promptCalls: Array<{ sessionId: string; message: string; personaPrompt: string }> = []
  let activeToolCallSeq = 0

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
    async createChatSession(sessionOptions) {
      createdSessions.push(sessionOptions)
      const sessionId = sessionOptions.sessionId ?? 'session'
      let currentPersona = sessionOptions.personaPrompt ?? ''
      let streaming = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile =
        sessionOptions.sessionFile ??
        (sessionOptions.sessionDir
          ? path.join(sessionOptions.sessionDir, `2026-12-20T00-00-00-000Z_${sessionId}.jsonl`)
          : undefined)
      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.writeFile(sessionFile, '', 'utf8')
      }

      const callTool = async (
        toolName: string,
        args: Record<string, unknown>,
        toolCallId = `tc-${++activeToolCallSeq}`,
      ): Promise<{ text: string; blocked?: boolean; isError?: boolean }> => {
        const decision = await sessionOptions.beforeToolCall({
          toolCallId,
          toolName,
          input: args,
        })
        if (decision?.block) {
          emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, args) })
          emit({ type: 'tool_end', id: toolCallId, isError: true, output: decision.reason })
          return { text: decision.reason, blocked: true, isError: true }
        }
        const tool = (sessionOptions.toolSet?.customTools ?? sessionOptions.customTools ?? []).find(
          (item) => item.name === toolName,
        )
        if (!tool) throw new Error(`Custom tool ${toolName} not found`)
        emit({ type: 'tool_start', id: toolCallId, name: toolName, summary: toolSummary(toolName, args) })
        const result = await tool.execute(args)
        emit({ type: 'tool_end', id: toolCallId, isError: Boolean(result.isError), output: result.text })
        return { text: result.text, isError: Boolean(result.isError) }
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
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
          promptCalls.push({ sessionId, message, personaPrompt: currentPersona })
          try {
            if (options.onPrompt) {
              await options.onPrompt({
                sessionId,
                message,
                personaPrompt: currentPersona,
                sessionOptions,
                emit,
                callTool,
              })
            } else {
              emit({ type: 'text', delta: `Reply from ${sessionId}` })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            streaming = false
          }
        },
        async steer() {},
        async abort() {},
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        setPersonaPrompt(next) {
          currentPersona = next
        },
        dispose() {},
      }
      return handle
    },
    shutdown() {},
  }

  return { backend, createdSessions, promptCalls }
}

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 4_000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('Timed out waiting for condition')
}

describe('BotCommunicationGuard', () => {
  it('refuses self-messages without consuming budget', () => {
    const guard = new BotCommunicationGuard({ maxCallsPerHour: 5 })
    const result = guard.checkAndRecordCall({ senderBotId: 'alpha', targetBotId: 'alpha' })
    expect(result).toMatchObject({ allowed: false, code: 'self_message' })
    expect(guard.getUsage('alpha').callsUsed).toBe(0)
  })

  it('stamps chain metadata and enforces the 5-hop depth cap', () => {
    const guard = new BotCommunicationGuard({ maxHops: 5 })
    let chain = null
    for (let hop = 1; hop <= 5; hop++) {
      const sender = `b${hop - 1}`
      const target = `b${hop}`
      const result = guard.checkAndRecordCall({ senderBotId: sender, targetBotId: target, activeChain: chain })
      expect(result.allowed).toBe(true)
      if (!result.allowed) return
      expect(result.nextChain.hops).toBe(hop)
      expect(result.nextChain.path).toHaveLength(hop + 1)
      if (chain) expect(result.nextChain.chainId).toBe(chain.chainId)
      chain = result.nextChain
    }

    const refused = guard.checkAndRecordCall({ senderBotId: 'b5', targetBotId: 'b6', activeChain: chain })
    expect(refused).toMatchObject({ allowed: false, code: 'depth_cap' })
    if (!refused.allowed) {
      expect(refused.reason).toContain('5')
    }
    expect(guard.getUsage('b5').callsUsed).toBe(0)
  })

  it('permits single request-reply while refusing A->B->A->B and longer directed-edge cycles', () => {
    const guard = new BotCommunicationGuard({ maxHops: 10 })

    // A -> B (allowed)
    const hop1 = guard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B' })
    expect(hop1.allowed).toBe(true)
    if (!hop1.allowed) return

    // B -> A (single reply allowed)
    const hop2 = guard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'A', activeChain: hop1.nextChain })
    expect(hop2.allowed).toBe(true)
    if (!hop2.allowed) return

    // A -> B again (directed edge A->B repeated -> cycle_detected)
    const hop3 = guard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', activeChain: hop2.nextChain })
    expect(hop3).toMatchObject({ allowed: false, code: 'cycle_detected' })

    // A -> B -> C -> B (allowed reply) -> C (refused)
    const c1 = guard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B' })
    expect(c1.allowed).toBe(true)
    if (!c1.allowed) return
    const c2 = guard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'C', activeChain: c1.nextChain })
    expect(c2.allowed).toBe(true)
    if (!c2.allowed) return
    const c3 = guard.checkAndRecordCall({ senderBotId: 'C', targetBotId: 'B', activeChain: c2.nextChain })
    expect(c3.allowed).toBe(true)
    if (!c3.allowed) return
    const c4 = guard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'C', activeChain: c3.nextChain })
    expect(c4).toMatchObject({ allowed: false, code: 'cycle_detected' })

    // A -> B -> C -> A -> B (refused)
    const l1 = guard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B' })
    if (!l1.allowed) throw new Error('expected allowed')
    const l2 = guard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'C', activeChain: l1.nextChain })
    if (!l2.allowed) throw new Error('expected allowed')
    const l3 = guard.checkAndRecordCall({ senderBotId: 'C', targetBotId: 'A', activeChain: l2.nextChain })
    if (!l3.allowed) throw new Error('expected allowed')
    const l4 = guard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', activeChain: l3.nextChain })
    expect(l4).toMatchObject({ allowed: false, code: 'cycle_detected' })
  })

  it('enforces per-bot hourly call budget, isolates bots, does not debit refusals, and resets after 1 hour', () => {
    let clock = 1_000_000
    const guard = new BotCommunicationGuard({ maxCallsPerHour: 2, maxTokensPerHour: 10_000, windowMs: 3_600_000, now: () => clock })

    expect(guard.checkAndRecordCall({ senderBotId: 'bot-a', targetBotId: 'bot-b' }).allowed).toBe(true)
    clock += 1_000
    expect(guard.checkAndRecordCall({ senderBotId: 'bot-a', targetBotId: 'bot-c' }).allowed).toBe(true)

    const refused = guard.checkAndRecordCall({ senderBotId: 'bot-a', targetBotId: 'bot-d' })
    expect(refused).toMatchObject({ allowed: false, code: 'call_budget_exceeded' })
    if (!refused.allowed) expect(refused.reason).toContain('2/2')

    // Bot B has its own independent budget.
    expect(guard.checkAndRecordCall({ senderBotId: 'bot-b', targetBotId: 'bot-c' }).allowed).toBe(true)

    // Advance past the first call only (3_600_000 ms from 1_000_000): 1 slot reopens.
    clock = 1_000_000 + 3_600_000
    expect(guard.getUsage('bot-a').callsUsed).toBe(1)
    expect(guard.checkAndRecordCall({ senderBotId: 'bot-a', targetBotId: 'bot-d' }).allowed).toBe(true)
  })

  it('enforces per-bot hourly token budget across outbound calls and turn tokens', () => {
    let clock = 5_000_000
    const guard = new BotCommunicationGuard({ maxCallsPerHour: 10, maxTokensPerHour: 100, windowMs: 3_600_000, now: () => clock })

    expect(guard.checkAndRecordCall({ senderBotId: 'bot-a', targetBotId: 'bot-b', estimatedTokens: 40 }).allowed).toBe(true)
    guard.recordTurnTokens('bot-a', 45)
    expect(guard.getUsage('bot-a').tokensUsed).toBe(85)

    // Outbound message needing 20 tokens exceeds remaining 15.
    const refused = guard.checkAndRecordCall({ senderBotId: 'bot-a', targetBotId: 'bot-b', estimatedTokens: 20 })
    expect(refused).toMatchObject({ allowed: false, code: 'token_budget_exceeded' })
    expect(guard.getUsage('bot-a').tokensUsed).toBe(85)
    expect(guard.getUsage('bot-a').callsUsed).toBe(1)

    // After rolling window expires, budget resets.
    clock += 3_600_001
    expect(guard.getUsage('bot-a').tokensUsed).toBe(0)
    expect(guard.checkAndRecordCall({ senderBotId: 'bot-a', targetBotId: 'bot-b', estimatedTokens: 50 }).allowed).toBe(true)
  })
})

describe('Shared origin, chain, persona, and completion tracker helpers', () => {
  it('parses origin/chain safely, formats origin prompts, and preserves fields in transcript reducer', () => {
    const botOrigin = parseMessageOrigin({ kind: 'bot', botId: 'arch-1', botName: 'Architect' })
    expect(botOrigin).toEqual({ kind: 'bot', botId: 'arch-1', botName: 'Architect' })
    expect(parseMessageOrigin({ kind: 'bot', botId: '' })).toBeUndefined()
    expect(parseMessageOrigin({ kind: 'system', source: 'monitor', label: 'Alert' })).toEqual({
      kind: 'system',
      source: 'monitor',
      label: 'Alert',
    })

    const chain = parseMessageChain({ chainId: 'chain-1', hops: 2, path: ['a', 'b', 'c'] })
    expect(chain).toEqual({ chainId: 'chain-1', hops: 2, path: ['a', 'b', 'c'] })
    expect(parseMessageChain({ chainId: 'chain-1', hops: -1, path: ['a'] })).toBeUndefined()

    expect(formatOriginPrompt('Please check tests', botOrigin, chain, 5)).toContain('Message from bot "Architect"')
    expect(formatOriginPrompt('Please check tests', botOrigin, chain, 5)).toContain('hop 2/5')
    expect(formatOriginPrompt('Disk low', { kind: 'system', label: 'Monitor' })).toContain('System message (Monitor)')
    expect(toolSummary('message_bot', { botId: 'rev-1', text: 'Check this PR' })).toBe('to rev-1: Check this PR')

    const next = applyAgentChatEvent(EMPTY_TRANSCRIPT, {
      type: 'user',
      text: 'Hello B',
      origin: botOrigin,
      chain,
      messageId: '1',
      timestamp: 1000,
    })
    expect(next.items[0]).toMatchObject({ kind: 'user', origin: botOrigin, chain })
  })

  it('keeps reply-once protocol in AGENTS.md, list_bots discovery and guards in message_bot metadata, and strict reply discipline in active bot-turn persona prompts', () => {
    const agentsMd = renderBotAgentsMd({
      id: 'comm-1',
      name: 'Comm Bot',
      createdAt: Date.UTC(2026, 11, 20),
      about: '',
    })
    expect(agentsMd).toContain('## Bot-to-bot messaging')
    expect(agentsMd).toContain('message_bot')
    expect(agentsMd).toContain('answer once directly in your response')
    expect(agentsMd).not.toContain('list_bots')
    expect(agentsMd).not.toContain("scope: 'peers'")
    expect(agentsMd).not.toContain("scope: 'all'")
    expect(agentsMd).not.toContain('hop limit')
    expect(agentsMd).not.toContain('Available peer bots:')
    expect(agentsMd).not.toContain('Active turn: replying to a bot-origin message')

    const basePrompt = renderBotPersonaPrompt()
    expect(basePrompt).toBe('')
    expect(basePrompt).not.toContain('## Bot-to-bot messaging')
    expect(basePrompt).not.toContain('Active turn: replying to a bot-origin message')

    const msgTool = createMessageBotTool({
      dispatchMessage: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })
    expect(msgTool.description).toContain('list_bots')
    expect(msgTool.description).toContain('"peers"')
    expect(msgTool.description).toContain('"all"')
    expect(msgTool.description).toMatch(/hop limit/i)
    expect(msgTool.description).toMatch(/cycle detection/i)
    expect(msgTool.description).toMatch(/hourly per-bot budget/i)
    expect(msgTool.description).toMatch(/top-level peer/i)
    expect(msgTool.description).toMatch(/post_channel_message/i)

    const replyPrompt = renderBotPersonaPrompt({
      activeBotOrigin: { botId: 'arch-1', botName: 'Architect', hops: 1, maxHops: 5 },
    })
    expect(replyPrompt).toContain('## Active turn: replying to a bot-origin message')
    expect(replyPrompt).toContain('hop 1 of 5')
    expect(replyPrompt).toContain('Answer once directly')
    expect(replyPrompt).not.toContain('## Bot-to-bot messaging')
  })

  it('tracks bot completions with origin and ignores aborted runs', () => {
    const tracker = new BotCompletionTracker()
    const origin = { kind: 'bot' as const, botId: 'a', botName: 'Alpha' }
    expect(tracker.observe('b', { type: 'user', text: 'Ping', origin })).toBeNull()
    expect(tracker.observe('b', { type: 'text', delta: 'Pong!' })).toBeNull()
    expect(tracker.observe('b', { type: 'message_end' })).toBeNull()
    expect(tracker.observe('b', { type: 'settled', aborted: false })).toEqual({
      body: 'Pong!',
      failed: false,
      origin,
    })

    // Aborted turn emits nothing.
    tracker.observe('b', { type: 'user', text: 'Ping again', origin })
    expect(tracker.observe('b', { type: 'settled', aborted: true })).toBeNull()
  })
})

describe('Bots DB persistence for origin and chain metadata', () => {
  it('persists bot-origin and system-origin messages with chain metadata and indexes them in FTS5', async () => {
    const dataDir = await makeTempDir()
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())

    db.insertBot({
      id: 'target-1',
      name: 'Target',
      createdAt: 1000,
      updatedAt: 1000,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: {
        showThinkingAndTools: false,
      },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const botMsgId = db.insertMessage(
      'target-1',
      {
        kind: 'user',
        text: 'Check latency spike on checkout',
        origin: { kind: 'bot', botId: 'sender-1', botName: 'Sender' },
        chain: { chainId: 'chain-abc', hops: 2, path: ['root', 'sender-1', 'target-1'] },
      },
      2000,
    )
    const sysMsgId = db.insertMessage(
      'target-1',
      {
        kind: 'user',
        text: 'CPU threshold exceeded',
        origin: { kind: 'system', source: 'monitor', label: 'Monitor' },
      },
      3000,
    )

    const rawRows = db.listMessages('target-1')
    expect(rawRows[0].role).toBe('user')
    expect(rawRows[1].role).toBe('system')

    const { transcript } = db.hydrateTranscript('target-1')
    expect(transcript.items[0]).toMatchObject({
      kind: 'user',
      text: 'Check latency spike on checkout',
      origin: { kind: 'bot', botId: 'sender-1', botName: 'Sender' },
      chain: { chainId: 'chain-abc', hops: 2, path: ['root', 'sender-1', 'target-1'] },
    })
    expect(transcript.items[1]).toMatchObject({
      kind: 'user',
      text: 'CPU threshold exceeded',
      origin: { kind: 'system', source: 'monitor', label: 'Monitor' },
    })

    expect(db.readMessage('target-1', botMsgId)).toMatchObject({
      origin: { kind: 'bot', botId: 'sender-1', botName: 'Sender' },
      chain: { chainId: 'chain-abc', hops: 2 },
    })
    expect(db.readMessage('target-1', sysMsgId)).toMatchObject({
      role: 'system',
      origin: { kind: 'system', source: 'monitor', label: 'Monitor' },
    })

    expect(db.searchMessages('target-1', { query: 'latency spike' })).toHaveLength(1)
    expect(db.searchMessages('target-1', { query: 'CPU threshold' })).toHaveLength(1)
    db.verifyFtsIntegrity()
  })
})

describe('Bot manager headless runs, serialization, and loop guards', () => {
  it('delivers message_bot headless, records origin/chain, increments unread, and applies reply-discipline prompt', async () => {
    const dataDir = await makeTempDir()
    const events: Array<{ event: string; payload: unknown }> = []
    let botAId = ''
    let botBId = ''
    let botAToolResult = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, personaPrompt, emit, callTool }) => {
        if (sessionId === botAId && message.includes('Ask Beta')) {
          const result = await callTool('message_bot', { botId: botBId, text: 'Please summarize status.' })
          botAToolResult = result.text
          emit({ type: 'text', delta: 'Sent request to Beta.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === botBId) {
          if (message.includes('Please summarize status.')) {
            expect(personaPrompt).toContain('Active turn: replying to a bot-origin message')
            expect(personaPrompt).toContain('Answer once directly')
            emit({ type: 'text', delta: 'Status is green.' })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
            return
          }
          expect(personaPrompt).not.toContain('Active turn: replying to a bot-origin message')
          emit({ type: 'text', delta: 'Normal user reply.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        }
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: <K extends 'bots:event' | 'bots:channel' | 'bots:list' | 'bots:attachments' | 'bots:knowledge' | 'bots:pins' | 'bots:metrics'>(event: K, payload: AppEvents[K]) => {
        events.push({ event, payload })
      },
    })
    closeables.push(() => manager.shutdown())

    const botA = await manager.api.create({ name: 'Alpha', about: 'Delegate when asked.' })
    const botB = await manager.api.create({ name: 'Beta', about: 'Answer concisely.' })
    botAId = botA.id
    botBId = botB.id

    await manager.api.prompt(botA.id, 'Ask Beta')
    await waitFor(
      async () => (await manager.api.list()).bots.find((b) => b.id === botB.id),
      (bot) => Boolean(bot && !bot.busy && bot.unread >= 1 && bot.lastMessage?.includes('Status is green')),
    )

    expect(botAToolResult).toContain('delivered and woke the target bot')
    expect(botAToolResult).toContain('hop 1')

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const bMessages = db.listMessages(botB.id)
    const inboundPayload = JSON.parse(bMessages[0].payload) as {
      kind: string
      text: string
      origin?: { kind: string; botId?: string; botName?: string }
      chain?: { chainId: string; hops: number; path: string[] }
    }
    expect(inboundPayload).toMatchObject({
      kind: 'user',
      text: 'Please summarize status.',
      origin: { kind: 'bot', botId: botA.id, botName: 'Alpha' },
      chain: { hops: 1, path: [botA.id, botB.id] },
    })

    // User turn on Beta afterwards clears the reply-discipline section.
    await manager.api.prompt(botB.id, 'Direct user question')
    await waitFor(
      async () => (await manager.api.list()).bots.find((b) => b.id === botB.id),
      (bot) => Boolean(bot && !bot.busy && bot.lastMessage?.includes('Normal user reply')),
    )
    expect(events.some((e) => e.event === 'bots:list')).toBe(true)
  })

  it('serializes concurrent bot-to-bot messages delivered to a busy target bot', async () => {
    const dataDir = await makeTempDir()
    const runOrder: string[] = []
    let concurrent = 0
    let maxConcurrent = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const senderIds = new Set<string>()
    let botBId = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (senderIds.has(sessionId)) {
          await callTool('message_bot', { botId: botBId, text: message.includes('first') ? 'MSG-1' : 'MSG-2' })
          emit({ type: 'text', delta: 'Dispatched.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        concurrent++
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        const tag = message.includes('MSG-1') ? 'MSG-1' : 'MSG-2'
        runOrder.push(`start:${tag}`)
        if (tag === 'MSG-1') await firstGate
        runOrder.push(`end:${tag}`)
        concurrent--
        emit({ type: 'text', delta: `Done ${tag}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const sender1 = await manager.api.create({ name: 'Sender One', about: '' })
    const sender2 = await manager.api.create({ name: 'Sender Two', about: '' })
    const botB = await manager.api.create({ name: 'Target', about: '' })
    senderIds.add(sender1.id)
    senderIds.add(sender2.id)
    botBId = botB.id

    await manager.api.prompt(sender1.id, 'Send first')
    await waitFor(
      () => runOrder,
      (order) => order.includes('start:MSG-1'),
    )
    await manager.api.prompt(sender2.id, 'Send second')
    await new Promise((resolve) => setTimeout(resolve, 40))

    // MSG-2 must NOT start while MSG-1 is still running.
    expect(runOrder).toEqual(['start:MSG-1'])
    releaseFirst()

    await waitFor(
      () => runOrder,
      (order) => order.includes('end:MSG-2'),
    )
    expect(maxConcurrent).toBe(1)
    expect(runOrder).toEqual(['start:MSG-1', 'end:MSG-1', 'start:MSG-2', 'end:MSG-2'])

    const targetSummary = (await manager.api.list()).bots.find((b) => b.id === botB.id)
    expect(targetSummary?.unread).toBe(2)
  })

  it('refuses depth-cap, cycle, and hourly budget violations without waking the refused target', async () => {
    const dataDir = await makeTempDir()
    const toolErrors: string[] = []
    let botIds: string[] = []

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        // Depth test: bot0 -> bot1 -> bot2 (allowed with maxHops=2); bot2 -> bot3 (refused).
        if (message.includes('DEPTH_TEST')) {
          const idx = botIds.indexOf(sessionId)
          if (idx >= 0 && idx < 3) {
            const res = await callTool('message_bot', { botId: botIds[idx + 1], text: 'DEPTH_TEST' })
            if (res.isError) toolErrors.push(res.text)
          }
          emit({ type: 'text', delta: `Hop ${idx} done` })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }

        // Budget test: sender has maxCallsPerHour = 1.
        if (message.includes('BUDGET_TEST')) {
          const res1 = await callTool('message_bot', { botId: botIds[1], text: 'first call' })
          const res2 = await callTool('message_bot', { botId: botIds[2], text: 'second call' })
          if (res1.isError) toolErrors.push(res1.text)
          if (res2.isError) toolErrors.push(res2.text)
          emit({ type: 'text', delta: 'Budget checked' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }

        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const depthManager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      communicationGuard: { maxHops: 2, maxCallsPerHour: 10 },
      emitEvent: () => undefined,
    })
    closeables.push(() => depthManager.shutdown())

    const b0 = await depthManager.api.create({ name: 'B0', about: '' })
    const b1 = await depthManager.api.create({ name: 'B1', about: '' })
    const b2 = await depthManager.api.create({ name: 'B2', about: '' })
    const b3 = await depthManager.api.create({ name: 'B3', about: '' })
    botIds = [b0.id, b1.id, b2.id, b3.id]

    await depthManager.api.prompt(b0.id, 'DEPTH_TEST')
    await waitFor(
      () => toolErrors.length,
      (len) => len >= 1,
    )
    expect(toolErrors[0]).toMatch(/depth limit|maximum chain depth/i)

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.listMessages(b3.id)).toHaveLength(0)

    // Budget enforcement in a fresh manager instance.
    const budgetDir = await makeTempDir('opengit-bot-budget-unit-')
    const budgetErrors: string[] = []
    let targetIds: string[] = []
    const budgetFake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === targetIds[0] && message.includes('BUDGET_TEST')) {
          const r1 = await callTool('message_bot', { botId: targetIds[1], text: 'call one' })
          const r2 = await callTool('message_bot', { botId: targetIds[2], text: 'call two' })
          if (r1.isError) budgetErrors.push(r1.text)
          if (r2.isError) budgetErrors.push(r2.text)
        }
        emit({ type: 'text', delta: 'Done' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const budgetManager = createBotsApi({
      backend: budgetFake.backend,
      dataDir: () => budgetDir,
      communicationGuard: { maxHops: 5, maxCallsPerHour: 1 },
      emitEvent: () => undefined,
    })
    closeables.push(() => budgetManager.shutdown())

    const s0 = await budgetManager.api.create({ name: 'S0', about: '' })
    const s1 = await budgetManager.api.create({ name: 'S1', about: '' })
    const s2 = await budgetManager.api.create({ name: 'S2', about: '' })
    targetIds = [s0.id, s1.id, s2.id]

    await budgetManager.api.prompt(s0.id, 'BUDGET_TEST')
    await waitFor(
      () => budgetErrors.length,
      (len) => len >= 1,
    )
    expect(budgetErrors[0]).toMatch(/budget/i)

    const budgetDb = openBotsDb(path.join(budgetDir, 'bots.sqlite'))
    closeables.push(() => budgetDb.close())
    expect(budgetDb.listMessages(s2.id)).toHaveLength(0)
  })
})
