import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyAgentChatEvent, EMPTY_TRANSCRIPT, toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  formatOriginPrompt,
  formatQuotedPrompt,
  isQuoteJumpableInBot,
  makeQuoteExcerpt,
  parseMessageChain,
  parseMessageOrigin,
  parseMessageQuote,
  renderBotAgentsMd,
  renderBotPersonaPrompt,
  resolveQuoteAuthorLabel,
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
  onSteer?: (ctx: {
    sessionId: string
    message: string
    emit: (event: AgentChatSessionEvent) => void
  }) => Promise<void> | void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const promptCalls: Array<{ sessionId: string; message: string; personaPrompt: string }> = []
  const steerCalls: Array<{ sessionId: string; message: string }> = []
  const emittersBySession = new Map<string, (event: AgentChatSessionEvent) => void>()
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
      emittersBySession.set(sessionId, emit)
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
        async steer(message) {
          steerCalls.push({ sessionId, message })
          if (options.onSteer) {
            await options.onSteer({ sessionId, message, emit })
          }
        },
        clearQueue() {},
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

  return { backend, createdSessions, promptCalls, steerCalls, emittersBySession }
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

describe('message_bot quotedMessageId, cross-bot quote attribution, and recipient-local message IDs', () => {
  it('exposes quotedMessageId schema and documents sender-local scope, ID discovery, and metadata-only semantics', () => {
    const tool = createMessageBotTool({
      dispatchMessage: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })
    const props = (tool.parameters as { properties: Record<string, Record<string, unknown>> }).properties
    expect(props.quotedMessageId).toMatchObject({ type: 'integer', minimum: 1 })
    expect(tool.promptSnippet).toContain('quotedMessageId')
    expect(tool.description).toMatch(/own transcript/i)
    expect(tool.description).toContain('bot_search_history')
    expect(tool.description).toMatch(/message #<id>/i)
    expect(tool.description).toMatch(/context\/metadata only/i)

    expect(toolSummary('message_bot', { botId: 'rev-1', text: 'Check this PR' })).toBe('to rev-1: Check this PR')
    expect(toolSummary('message_bot', { botId: 'rev-1', text: 'Check this PR', quotedMessageId: 42 })).toBe(
      'to rev-1: Check this PR (quoting #42)',
    )
  })

  it('sanitizes and bounds quote excerpts, parses legacy and cross-bot quotes, and resolves relative attribution', () => {
    // Control-char sanitization and 240-char cap.
    const dirty = `Hello\x00\x07\x1Bworld\r\n\r\n\r\n\r\n${'x'.repeat(300)}`
    const bounded = makeQuoteExcerpt(dirty)
    expect(bounded.length).toBeLessThanOrEqual(240)
    expect(bounded.endsWith('…')).toBe(true)
    expect(bounded).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/)
    expect(bounded).not.toContain('\r')
    expect(bounded).not.toContain('\n\n\n')
    expect(bounded.startsWith('Helloworld\n\n')).toBe(true)

    // Backward-compatible parsing of legacy user quotes.
    const legacyUserQuote = parseMessageQuote({ messageId: '7', author: 'user', excerpt: 'Earlier user note' })
    expect(legacyUserQuote).toEqual({ messageId: '7', author: 'user', excerpt: 'Earlier user note' })
    const legacyBotQuote = parseMessageQuote({ messageId: 8, author: 'bot', excerpt: 'Earlier bot note' })
    expect(legacyBotQuote).toEqual({ messageId: '8', author: 'bot', excerpt: 'Earlier bot note' })
    expect(parseMessageQuote({ messageId: -1, author: 'user', excerpt: 'bad' })).toBeUndefined()
    expect(parseMessageQuote({ messageId: '1', author: 'user', excerpt: '\x00\x07  ' })).toBeUndefined()

    // Oversized persisted excerpt is bounded on parse; user quotes strip stray bot author fields.
    const parsedUser = parseMessageQuote({
      messageId: '9',
      author: 'user',
      excerpt: 'a'.repeat(400),
      sourceBotId: 'bot-a',
      sourceBotName: 'Alpha',
      authorBotId: 'bot-ignored',
      authorBotName: 'Ignored',
    })
    expect(parsedUser).toMatchObject({
      messageId: '9',
      author: 'user',
      sourceBotId: 'bot-a',
      sourceBotName: 'Alpha',
    })
    expect(parsedUser?.excerpt.length).toBe(240)
    expect(parsedUser?.authorBotId).toBeUndefined()
    expect(parsedUser?.authorBotName).toBeUndefined()

    // Jumpability rules: legacy & same-bot quotes are jumpable; cross-bot sender-local IDs are not.
    expect(isQuoteJumpableInBot(legacyUserQuote!, 'bot-b')).toBe(true)
    expect(isQuoteJumpableInBot(legacyBotQuote!, 'bot-b')).toBe(true)
    expect(isQuoteJumpableInBot(parsedUser!, 'bot-a')).toBe(true)
    expect(isQuoteJumpableInBot(parsedUser!, 'bot-b')).toBe(false)

    // Legacy prompt rendering unchanged.
    expect(formatQuotedPrompt('Follow up', legacyUserQuote)).toBe(
      '[Replying to earlier message from the user (id: 7):]\n> Earlier user note\n\nFollow up',
    )
    expect(formatQuotedPrompt('Follow up', legacyBotQuote)).toBe(
      '[Replying to earlier message from you (the assistant) (id: 8):]\n> Earlier bot note\n\nFollow up',
    )

    // Relative prompt attribution for cross-bot quotes:
    // 1. User authored the quoted message -> "the user"
    const userPrompt = formatQuotedPrompt('Please act on this', parsedUser, { recipientBotId: 'bot-b' })
    expect(userPrompt).toContain('[Replying to earlier message from the user (sender message #9):]')

    // 2. Receiving bot itself authored the quoted message -> "you"
    const selfAuthoredQuote = parseMessageQuote({
      messageId: '12',
      author: 'bot',
      excerpt: 'Deploy checklist is complete.',
      sourceBotId: 'bot-a',
      sourceBotName: 'Alpha',
      authorBotId: 'bot-b',
      authorBotName: 'Beta',
    })!
    const selfPrompt = formatQuotedPrompt('Can we ship now?', selfAuthoredQuote, { recipientBotId: 'bot-b' })
    expect(selfPrompt).toContain('[Replying to earlier message from you (the assistant) (sender message #12):]')
    expect(selfPrompt).toContain('> Deploy checklist is complete.')

    // 3. Another bot authored the quoted message -> live name if available, fallback to snapshot, fallback to ID
    const thirdPartyQuote = parseMessageQuote({
      messageId: '15',
      author: 'bot',
      excerpt: 'Security scan passed.',
      sourceBotId: 'bot-a',
      sourceBotName: 'Alpha',
      authorBotId: 'bot-c',
      authorBotName: 'Gamma Snapshot',
    })!
    const liveNamePrompt = formatQuotedPrompt('FYI', thirdPartyQuote, {
      recipientBotId: 'bot-b',
      resolveBotName: (id) => (id === 'bot-c' ? 'Gamma Renamed' : undefined),
    })
    expect(liveNamePrompt).toContain('[Replying to earlier message from bot "Gamma Renamed" (id: bot-c) (sender message #15):]')

    const snapshotFallbackPrompt = formatQuotedPrompt('FYI', thirdPartyQuote, {
      recipientBotId: 'bot-b',
      resolveBotName: () => undefined,
    })
    expect(snapshotFallbackPrompt).toContain('[Replying to earlier message from bot "Gamma Snapshot" (id: bot-c) (sender message #15):]')

    const idOnlyQuote = parseMessageQuote({
      messageId: '16',
      author: 'bot',
      excerpt: 'No name snapshot.',
      sourceBotId: 'bot-a',
      authorBotId: 'bot-d',
    })!
    expect(formatQuotedPrompt('FYI', idOnlyQuote, { recipientBotId: 'bot-b' })).toContain(
      '[Replying to earlier message from bot "bot-d" (sender message #16):]',
    )

    // UI author label resolution (live name -> snapshot -> ID; legacy -> currentBotName; user -> You).
    expect(resolveQuoteAuthorLabel(legacyUserQuote!, { currentBotName: 'Beta' })).toBe('You')
    expect(resolveQuoteAuthorLabel(legacyBotQuote!, { currentBotName: 'Beta' })).toBe('Beta')
    expect(
      resolveQuoteAuthorLabel(thirdPartyQuote, {
        currentBotName: 'Beta',
        resolveBotName: (id) => (id === 'bot-c' ? 'Gamma Renamed' : undefined),
      }),
    ).toBe('Gamma Renamed')
    expect(
      resolveQuoteAuthorLabel(thirdPartyQuote, {
        currentBotName: 'Beta',
        resolveBotName: () => undefined,
      }),
    ).toBe('Gamma Snapshot')
    expect(resolveQuoteAuthorLabel(idOnlyQuote, { currentBotName: 'Beta' })).toBe('bot-d')

    // Recipient-local message ID in bot-origin prompt wrapper (user/system prompts untouched).
    const botOrigin = { kind: 'bot' as const, botId: 'bot-a', botName: 'Alpha' }
    const chain = { chainId: 'c1', hops: 1, path: ['bot-a', 'bot-b'] }
    expect(formatOriginPrompt('Hello', botOrigin, chain, 5, { messageId: '42' })).toBe(
      '[Message from bot "Alpha" (id: bot-a, message #42, hop 1/5):]\n\nHello',
    )
    expect(formatOriginPrompt('Hello user', { kind: 'user' }, undefined, 5, { messageId: '42' })).toBe('Hello user')
    expect(formatOriginPrompt('Hello plain', undefined, undefined, 5, { messageId: '42' })).toBe('Hello plain')
  })

  it('delivers quoted message_bot replies with server-built quote metadata, accurate relative prompt attribution, and immediate reply via exposed recipient message ID', async () => {
    const dataDir = await makeTempDir('opengit-bot-quote-delivery-')
    let botAId = ''
    let botBId = ''
    let userMsgIdInA = 0
    let assistantMsgIdInA = 0
    let fromCMsgIdInA = 0
    let attachmentOnlyMsgIdInA = 0
    let botBReceivedIdFromHeader = 0
    let botBQuoteReplyToolText = ''

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === botAId && message === 'QUOTE_USER_MSG') {
          const res = await callTool('message_bot', {
            botId: botBId,
            text: 'Handling user request',
            quotedMessageId: userMsgIdInA,
          })
          expect(res.isError).toBe(false)
          emit({ type: 'text', delta: 'Forwarded user quote.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === botAId && message === 'QUOTE_SELF_AND_C_AND_ATT') {
          const r1 = await callTool('message_bot', {
            botId: botBId,
            text: 'Referencing my own reply',
            quotedMessageId: assistantMsgIdInA,
          })
          expect(r1.isError).toBe(false)
          const r2 = await callTool('message_bot', {
            botId: botBId,
            text: 'Referencing Gamma message',
            quotedMessageId: fromCMsgIdInA,
          })
          expect(r2.isError).toBe(false)
          const r3 = await callTool('message_bot', {
            botId: botBId,
            text: 'Referencing attachment-only message',
            quotedMessageId: attachmentOnlyMsgIdInA,
          })
          expect(r3.isError).toBe(false)
          emit({ type: 'text', delta: 'Sent all quotes.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === botBId && message.includes('Handling user request')) {
          // Verify recipient-local message #<id> is exposed in the bot-origin wrapper and immediately usable!
          const idMatch = /\[Message from bot "Alpha" \(id: [^,]+, message #(\d+), hop 1\/5\):\]/.exec(message)
          expect(idMatch).not.toBeNull()
          botBReceivedIdFromHeader = Number(idMatch![1])
          // Immediately reply to Alpha quoting the inbound message ID directly without searching!
          const replyRes = await callTool('message_bot', {
            botId: botAId,
            text: 'Acknowledged your forwarded user quote.',
            quotedMessageId: botBReceivedIdFromHeader,
          })
          botBQuoteReplyToolText = replyRes.text
          expect(replyRes.isError).toBe(false)
          emit({ type: 'text', delta: 'Replied to Alpha with quote.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        emit({ type: 'text', delta: `OK from ${sessionId}` })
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

    const botA = await manager.api.create({ name: 'Alpha', about: '' })
    const botB = await manager.api.create({ name: 'Beta', about: '' })
    const botC = await manager.api.create({ name: 'Gamma', about: '' })
    botAId = botA.id
    botBId = botB.id

    // Seed earlier messages in Alpha's transcript (user text, assistant text, bot-C message, attachment-only user message).
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    userMsgIdInA = db.insertMessage(
      botA.id,
      {
        kind: 'user',
        text: `Original user instruction\x00 ${'z'.repeat(260)}`,
        quote: { messageId: '999', author: 'bot', excerpt: 'Should never be nested!' },
      },
      1000,
    )
    assistantMsgIdInA = db.insertMessage(
      botA.id,
      { kind: 'assistant', text: 'Alpha initial analysis summary.', thinking: 'hidden thought', streaming: false },
      1100,
    )
    fromCMsgIdInA = db.insertMessage(
      botA.id,
      {
        kind: 'user',
        text: 'Gamma audit verdict: green.',
        origin: { kind: 'bot', botId: botC.id, botName: 'Gamma' },
      },
      1200,
    )
    attachmentOnlyMsgIdInA = db.insertMessage(
      botA.id,
      {
        kind: 'user',
        text: '',
        attachments: [{ name: 'release-plan.pdf', attachmentKind: 'document', stored: true }],
      },
      1300,
    )

    // 1. Alpha quotes userMsgIdInA -> Beta receives quote + message #id -> Beta immediately replies to Alpha quoting that message #id!
    await manager.api.prompt(botA.id, 'QUOTE_USER_MSG')
    await waitFor(
      () => fake.promptCalls.some((c) => c.sessionId === botA.id && c.message.includes('Acknowledged your forwarded user quote.')),
      Boolean,
    )

    // Verify Beta's received prompt & persisted message for userMsgIdInA.
    const betaUserQuotePrompt = fake.promptCalls.find(
      (c) => c.sessionId === botB.id && c.message.includes('Handling user request'),
    )!
    expect(betaUserQuotePrompt.message).toContain(`[Message from bot "Alpha" (id: ${botA.id}, message #${botBReceivedIdFromHeader}, hop 1/5):]`)
    expect(betaUserQuotePrompt.message).toContain(`[Replying to earlier message from the user (sender message #${userMsgIdInA}):]`)
    expect(betaUserQuotePrompt.message).not.toContain('Should never be nested!')
    expect(betaUserQuotePrompt.message).not.toContain('\x00')

    const persistedBetaMsg = db.readMessage(botB.id, botBReceivedIdFromHeader)
    expect(persistedBetaMsg?.quote).toMatchObject({
      messageId: String(userMsgIdInA),
      author: 'user',
      sourceBotId: botA.id,
      sourceBotName: 'Alpha',
    })
    expect(persistedBetaMsg?.quote?.excerpt.length).toBeLessThanOrEqual(240)
    expect(persistedBetaMsg?.quote?.excerpt).not.toContain('\x00')

    // Verify Alpha received Beta's immediate reply quoting Alpha's own message (which was from Alpha -> "you" relative to Alpha!).
    expect(botBQuoteReplyToolText).toContain(`(quoting #${botBReceivedIdFromHeader})`)
    const alphaReplyPrompt = fake.promptCalls.find(
      (c) => c.sessionId === botA.id && c.message.includes('Acknowledged your forwarded user quote.'),
    )!
    expect(alphaReplyPrompt.message).toContain(`[Replying to earlier message from you (the assistant) (sender message #${botBReceivedIdFromHeader}):]`)
    expect(alphaReplyPrompt.message).toContain('> Handling user request')

    // 2. Rename Gamma -> Gamma v2, then have Alpha send quotes of self, Gamma, and attachment-only message.
    await manager.api.update(botC.id, { name: 'Gamma v2', about: '' })
    await manager.api.prompt(botA.id, 'QUOTE_SELF_AND_C_AND_ATT')
    await waitFor(
      () => fake.promptCalls.some((c) => c.sessionId === botB.id && c.message.includes('Referencing attachment-only message')),
      Boolean,
    )

    const selfPrompt = fake.promptCalls.find(
      (c) => c.sessionId === botB.id && c.message.includes('Referencing my own reply'),
    )!
    expect(selfPrompt.message).toContain(
      `[Replying to earlier message from bot "Alpha" (id: ${botA.id}) (sender message #${assistantMsgIdInA}):]`,
    )
    expect(selfPrompt.message).toContain('> Alpha initial analysis summary.')

    const gammaPrompt = fake.promptCalls.find(
      (c) => c.sessionId === botB.id && c.message.includes('Referencing Gamma message'),
    )!
    expect(gammaPrompt.message).toContain(
      `[Replying to earlier message from bot "Gamma v2" (id: ${botC.id}) (sender message #${fromCMsgIdInA}):]`,
    )
    expect(gammaPrompt.message).toContain('> Gamma audit verdict: green.')

    const attPrompt = fake.promptCalls.find(
      (c) => c.sessionId === botB.id && c.message.includes('Referencing attachment-only message'),
    )!
    expect(attPrompt.message).toContain(`[Replying to earlier message from the user (sender message #${attachmentOnlyMsgIdInA}):]`)
    expect(attPrompt.message).toContain('> Attached release-plan.pdf')
  })

  it('rejects missing/invalid, nonexistent, future, foreign-bot, and non-quotable quotedMessageId without waking target or consuming budget', async () => {
    const dataDir = await makeTempDir('opengit-bot-quote-validate-')
    let botAId = ''
    let botBId = ''
    let foreignMsgId = 0
    let toolMsgId = 0
    let approvalMsgId = 0
    let noticeMsgId = 0
    let notificationMsgId = 0
    let systemMsgId = 0
    let thinkingOnlyMsgId = 0
    let emptyErrorMsgId = 0
    const results: Array<{ label: string; isError: boolean; text: string }> = []

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === botAId && message === 'RUN_INVALID_QUOTES') {
          const cases: Array<[string, Record<string, unknown>]> = [
            ['null', { botId: botBId, text: 'hi', quotedMessageId: null }],
            ['empty-string', { botId: botBId, text: 'hi', quotedMessageId: '' }],
            ['string-num', { botId: botBId, text: 'hi', quotedMessageId: '1' }],
            ['zero', { botId: botBId, text: 'hi', quotedMessageId: 0 }],
            ['negative', { botId: botBId, text: 'hi', quotedMessageId: -3 }],
            ['float', { botId: botBId, text: 'hi', quotedMessageId: 1.5 }],
            ['nonexistent', { botId: botBId, text: 'hi', quotedMessageId: 999999 }],
            ['future', { botId: botBId, text: 'hi', quotedMessageId: emptyErrorMsgId + 10 }],
            ['foreign', { botId: botBId, text: 'hi', quotedMessageId: foreignMsgId }],
            ['tool', { botId: botBId, text: 'hi', quotedMessageId: toolMsgId }],
            ['approval', { botId: botBId, text: 'hi', quotedMessageId: approvalMsgId }],
            ['notice', { botId: botBId, text: 'hi', quotedMessageId: noticeMsgId }],
            ['notification', { botId: botBId, text: 'hi', quotedMessageId: notificationMsgId }],
            ['system', { botId: botBId, text: 'hi', quotedMessageId: systemMsgId }],
            ['thinking-only', { botId: botBId, text: 'hi', quotedMessageId: thinkingOnlyMsgId }],
            ['empty-error', { botId: botBId, text: 'hi', quotedMessageId: emptyErrorMsgId }],
          ]
          for (const [label, args] of cases) {
            const res = await callTool('message_bot', args)
            results.push({ label, isError: Boolean(res.isError), text: res.text })
          }
          emit({ type: 'text', delta: 'Validation sweep complete.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === botAId && message === 'SEND_VALID_AFTER_FAILURES') {
          const res = await callTool('message_bot', { botId: botBId, text: 'No quote valid call' })
          results.push({ label: 'valid-no-quote', isError: Boolean(res.isError), text: res.text })
          emit({ type: 'text', delta: 'Sent valid call.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        emit({ type: 'text', delta: 'Target reply.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    // Strict call budget of 1 so any debit from invalid calls would block the later valid call.
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      communicationGuard: { maxHops: 5, maxCallsPerHour: 1 },
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const botA = await manager.api.create({ name: 'Alpha', about: '' })
    const botB = await manager.api.create({ name: 'Beta', about: '' })
    const botC = await manager.api.create({ name: 'Gamma', about: '' })
    botAId = botA.id
    botBId = botB.id

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    foreignMsgId = db.insertMessage(botC.id, { kind: 'user', text: 'Secret in Gamma transcript' }, 1000)
    toolMsgId = db.insertMessage(
      botA.id,
      { kind: 'tool', id: 't1', name: 'bash', summary: 'ls', status: 'done', output: 'ok' },
      1100,
    )
    approvalMsgId = db.insertMessage(
      botA.id,
      { kind: 'approval', requestId: 'a1', tool: 'bash', summary: 'ls', answer: 'allowed' },
      1200,
    )
    noticeMsgId = db.insertMessage(botA.id, { kind: 'notice', tone: 'info', text: 'Compacted.' }, 1300)
    notificationMsgId = db.insertMessage(
      botA.id,
      { kind: 'notification', notificationId: 'n1', botId: botA.id, message: 'Heads up' },
      1400,
    )
    systemMsgId = db.insertMessage(
      botA.id,
      { kind: 'user', text: 'System tick', origin: { kind: 'system', source: 'monitor', label: 'Monitor' } },
      1500,
    )
    thinkingOnlyMsgId = db.insertMessage(
      botA.id,
      { kind: 'assistant', text: '', thinking: 'Only internal thoughts', streaming: false },
      1600,
    )
    emptyErrorMsgId = db.insertMessage(
      botA.id,
      { kind: 'assistant', text: '', thinking: '', error: 'Provider timeout', streaming: false },
      1700,
    )

    await manager.api.prompt(botA.id, 'RUN_INVALID_QUOTES')
    await waitFor(
      () => results.length,
      (len) => len === 16,
    )

    for (const entry of results) {
      expect(entry.isError, `expected ${entry.label} to fail`).toBe(true)
      expect(entry.text).not.toContain('Secret in Gamma transcript')
    }
    // Target bot B was NEVER hydrated or woken and received 0 messages!
    expect(fake.createdSessions.some((s) => s.sessionId === botB.id)).toBe(false)
    expect(db.listMessages(botB.id)).toHaveLength(0)

    // Budget was NOT consumed by any invalid quote attempt, so 1 valid no-quote call succeeds now!
    await manager.api.prompt(botA.id, 'SEND_VALID_AFTER_FAILURES')
    await waitFor(
      () => fake.promptCalls.some((c) => c.sessionId === botB.id && c.message.includes('No quote valid call')),
      Boolean,
    )
    const validEntry = results.find((r) => r.label === 'valid-no-quote')
    expect(validEntry?.isError).toBe(false)
    expect(validEntry?.text).not.toContain('quoting #')
    const betaMsg = db.listMessages(botB.id)[0]
    expect(JSON.parse(betaMsg.payload).quote).toBeUndefined()
  })

  it('exposes the exact persisted recipient-local message ID in bot-origin prompt wrappers for direct, queued, and steered deliveries', async () => {
    const dataDir = await makeTempDir('opengit-bot-msg-id-delivery-')
    let releaseFirstTurn!: () => void
    const firstTurnHold = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve
    })
    let botAId = ''
    let botBId = ''
    let holdBeta = false

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === botAId) {
          await callTool('message_bot', { botId: botBId, text: message })
          emit({ type: 'text', delta: `Sent: ${message}` })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        if (sessionId === botBId && holdBeta) {
          holdBeta = false
          emit({ type: 'text', delta: 'Working on turn 1...' })
          await firstTurnHold
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
          return
        }
        emit({ type: 'text', delta: 'Done.' })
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

    const botA = await manager.api.create({ name: 'Alpha', about: '' })
    const botB = await manager.api.create({ name: 'Beta', about: '' })
    botAId = botA.id
    botBId = botB.id

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())

    // 1. Direct dispatch: Alpha -> idle Beta.
    await manager.api.prompt(botA.id, 'DIRECT_PAYLOAD')
    await waitFor(
      () => fake.promptCalls.some((c) => c.sessionId === botB.id && c.message.includes('DIRECT_PAYLOAD')),
      Boolean,
    )
    const directPrompt = fake.promptCalls.find((c) => c.sessionId === botB.id && c.message.includes('DIRECT_PAYLOAD'))!
    const directRow = db.listMessages(botB.id).find((r) => r.payload.includes('DIRECT_PAYLOAD'))!
    expect(directPrompt.message).toContain(
      `[Message from bot "Alpha" (id: ${botA.id}, message #${directRow.id}, hop 1/5):]`,
    )

    // 2. Start a held user turn on Beta so subsequent bot-origin messages queue in bot.inbox.
    await waitFor(
      async () => (await manager.api.list()).bots.find((b) => b.id === botB.id),
      (b) => Boolean(b && !b.busy),
    )
    holdBeta = true
    await manager.api.prompt(botB.id, 'HOLD_USER_TURN')
    await waitFor(
      () => fake.promptCalls.some((c) => c.sessionId === botB.id && c.message === 'HOLD_USER_TURN'),
      Boolean,
    )
    // Verify user-origin prompt wrapper is completely untouched.
    expect(fake.promptCalls.some((c) => c.sessionId === botB.id && c.message === 'HOLD_USER_TURN')).toBe(true)

    // Enqueue two bot-origin messages while Beta is busy: one stays queued, one gets steered!
    await manager.api.prompt(botA.id, 'QUEUED_PAYLOAD')
    await waitFor(
      async () => ((await manager.api.open(botB.id)).transcript.queued ?? []).some((q) => q.text === 'QUEUED_PAYLOAD'),
      Boolean,
    )
    await manager.api.prompt(botA.id, 'STEERED_PAYLOAD')
    await waitFor(
      async () => ((await manager.api.open(botB.id)).transcript.queued ?? []).some((q) => q.text === 'STEERED_PAYLOAD'),
      Boolean,
    )

    // 3. Steer STEERED_PAYLOAD while Beta is streaming HOLD_USER_TURN.
    const queuedBeforeSteer = (await manager.api.open(botB.id)).transcript.queued ?? []
    const steerTarget = queuedBeforeSteer.find((q) => q.text === 'STEERED_PAYLOAD')!
    await manager.api.steerQueued(botB.id, steerTarget.id)

    expect(fake.steerCalls).toHaveLength(1)
    const steeredPrompt = fake.steerCalls[0].message
    const steerIdMatch = /\[Message from bot "Alpha" \(id: [^,]+, message #(\d+), hop 1\/5\):\]/.exec(steeredPrompt)
    expect(steerIdMatch).not.toBeNull()
    const expectedSteeredId = Number(steerIdMatch![1])
    // Before steer_delivered fires, the row must NOT exist yet in bot_messages (no phantom rows).
    expect(db.readMessage(botB.id, expectedSteeredId)).toBeNull()

    // Deliver steer and verify the persisted bot_messages row ID matches the exact ID in the steered prompt wrapper!
    fake.emittersBySession.get(botB.id)!({ type: 'steer_delivered' })
    const persistedSteered = db.readMessage(botB.id, expectedSteeredId)
    expect(persistedSteered).not.toBeNull()
    expect(persistedSteered?.text).toBe('STEERED_PAYLOAD')

    // 4. Release HOLD_USER_TURN so QUEUED_PAYLOAD drains from bot.inbox via queued delivery.
    releaseFirstTurn()
    await waitFor(
      () => fake.promptCalls.some((c) => c.sessionId === botB.id && c.message.includes('QUEUED_PAYLOAD')),
      Boolean,
    )
    const queuedPrompt = fake.promptCalls.find((c) => c.sessionId === botB.id && c.message.includes('QUEUED_PAYLOAD'))!
    const queuedRow = db.listMessages(botB.id).find((r) => r.payload.includes('QUEUED_PAYLOAD'))!
    expect(queuedPrompt.message).toContain(
      `[Message from bot "Alpha" (id: ${botA.id}, message #${queuedRow.id}, hop 1/5):]`,
    )
  })
})
