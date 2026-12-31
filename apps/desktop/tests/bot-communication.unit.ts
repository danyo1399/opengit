import { existsSync, promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyAgentChatEvent, EMPTY_TRANSCRIPT, toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_INBOX_PAYLOAD_VERSION,
  BOT_INBOX_QUEUE_NAME,
  botInboxPartitionKey,
  formatDirectResponseObligationReminder,
  formatOriginPrompt,
  formatQuotedPrompt,
  isDirectBotReplyOrigin,
  isQuoteJumpableInBot,
  makeQuoteExcerpt,
  parseDirectBotMessageReplyTo,
  parseMessageChain,
  parseMessageOrigin,
  parseMessageQuote,
  renderBotAgentsMd,
  renderBotTurnInstructions,
  resolveQuoteAuthorLabel,
  type BotInboxItem,
} from '../src/shared/bots'
import { sanitizeChatEventForWeb, sanitizeTranscriptForWeb } from '../src/shared/remoteWeb'
import { deriveBotAiExchangeTrigger, parseExchangeMessages } from '../src/shared/botAiExchanges'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createQueuesService } from '../src/main/queues'
import { BotCompletionTracker } from '../src/shared/notifications'
import type { AiSettings, AppEvents } from '../src/shared/types'
import type {
  AgentBeforeSettleOutcome,
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { BotCommunicationGuard, createMessageBotTool, createPostTeamMessageTool, createRespondToMessageTool } from '../src/main/botCommunication'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createPiBackend } from '../src/main/piBackend'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'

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
  /** When true, runs `sessionOptions.beforeSettle` after each prompt step (mirroring Pi SDK's `agent_before_settle` loop). */
  enforceBeforeSettle?: boolean
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    sessionOptions: CreateChatSessionOptions
    emit: (event: AgentChatSessionEvent) => void
    callTool: (toolName: string, args: Record<string, unknown>, toolCallId?: string) => Promise<{ text: string; blocked?: boolean; isError?: boolean; details?: unknown }>
    stepIndex: number
    isContinuation: boolean
  }) => Promise<AgentBeforeSettleOutcome | void> | AgentBeforeSettleOutcome | void
  onSteer?: (ctx: {
    sessionId: string
    message: string
    emit: (event: AgentChatSessionEvent) => void
  }) => Promise<void> | void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const promptCalls: Array<{ sessionId: string; message: string; isContinuation?: boolean }> = []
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
      ): Promise<{ text: string; blocked?: boolean; isError?: boolean; details?: unknown }> => {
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
        return { text: result.text, isError: Boolean(result.isError), details: result.details }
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
          try {
            if (!options.enforceBeforeSettle) {
              promptCalls.push({ sessionId, message })
              if (options.onPrompt) {
                await options.onPrompt({
                  sessionId,
                  message,
                  sessionOptions,
                  emit,
                  callTool,
                  stepIndex: 0,
                  isContinuation: false,
                })
              } else {
                emit({ type: 'text', delta: `Reply from ${sessionId}` })
                emit({ type: 'message_end' })
                emit({ type: 'settled', aborted: false })
              }
              return
            }

            let stepIndex = 0
            let nextMessage = message
            let isContinuation = false
            let finalOutcome: AgentBeforeSettleOutcome = 'completed'
            for (;;) {
              promptCalls.push({ sessionId, message: nextMessage, isContinuation })
              let emittedSettled = false
              let observedError = false
              const wrappedEmit = (ev: AgentChatSessionEvent) => {
                if (ev.type === 'message_end' && ev.error) observedError = true
                if (ev.type === 'settled') {
                  emittedSettled = true
                  finalOutcome = ev.aborted ? 'aborted' : observedError ? 'error' : 'completed'
                  return
                }
                emit(ev)
              }
              const explicitOutcome = options.onPrompt
                ? await options.onPrompt({
                    sessionId,
                    message: nextMessage,
                    sessionOptions,
                    emit: wrappedEmit,
                    callTool,
                    stepIndex,
                    isContinuation,
                  })
                : undefined
              if (!options.onPrompt) {
                wrappedEmit({ type: 'text', delta: `Reply from ${sessionId}` })
                wrappedEmit({ type: 'message_end' })
              }
              if (explicitOutcome) {
                finalOutcome = explicitOutcome
              } else if (!emittedSettled) {
                finalOutcome = observedError ? 'error' : 'completed'
              }
              const decision = sessionOptions.beforeSettle
                ? await sessionOptions.beforeSettle({ outcome: finalOutcome })
                : undefined
              if (decision?.continueMessage) {
                nextMessage = decision.continueMessage
                isContinuation = true
                stepIndex++
                continue
              }
              emit({ type: 'settled', aborted: finalOutcome === 'aborted' })
              break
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

  it('allows explicit direct A->B->A->B multi-turn exchanges within hop cap while stopping multi-bot forwarding rings and strict channel/system cycles', () => {
    const guard = new BotCommunicationGuard({ maxHops: 5 })

    // Direct explicit exchange: A -> B (task) -> A (question) -> B (answer) -> A (result) -> B (hop 5) -> A (hop 6 refused by depth_cap)
    const h1 = guard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', allowDirectContinuation: true })
    expect(h1.allowed).toBe(true)
    if (!h1.allowed) return

    const h2 = guard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'A', activeChain: h1.nextChain, allowDirectContinuation: true })
    expect(h2.allowed).toBe(true)
    if (!h2.allowed) return

    const h3 = guard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', activeChain: h2.nextChain, allowDirectContinuation: true })
    expect(h3.allowed).toBe(true)
    if (!h3.allowed) return

    const h4 = guard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'A', activeChain: h3.nextChain, allowDirectContinuation: true })
    expect(h4.allowed).toBe(true)
    if (!h4.allowed) return
    expect(h4.nextChain.hops).toBe(4)

    const h5 = guard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', activeChain: h4.nextChain, allowDirectContinuation: true })
    expect(h5.allowed).toBe(true)
    if (!h5.allowed) return

    const h6 = guard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'A', activeChain: h5.nextChain, allowDirectContinuation: true })
    expect(h6).toMatchObject({ allowed: false, code: 'depth_cap' })

    // Multi-bot forwarding ring A -> B -> C -> A -> B is STILL rejected as cycle_detected even in direct mode!
    const ringGuard = new BotCommunicationGuard({ maxHops: 10 })
    const l1 = ringGuard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', allowDirectContinuation: true })
    if (!l1.allowed) throw new Error('expected allowed')
    const l2 = ringGuard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'C', activeChain: l1.nextChain, allowDirectContinuation: true })
    if (!l2.allowed) throw new Error('expected allowed')
    const l3 = ringGuard.checkAndRecordCall({ senderBotId: 'C', targetBotId: 'A', activeChain: l2.nextChain, allowDirectContinuation: true })
    if (!l3.allowed) throw new Error('expected allowed')
    const l4 = ringGuard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', activeChain: l3.nextChain, allowDirectContinuation: true })
    expect(l4).toMatchObject({ allowed: false, code: 'cycle_detected' })

    // Strict channel/system mode (`allowDirectContinuation: false`) still refuses A -> B -> A -> B as cycle_detected.
    const chGuard = new BotCommunicationGuard({ maxHops: 10 })
    const c1 = chGuard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', allowDirectContinuation: false })
    if (!c1.allowed) throw new Error('expected allowed')
    const c2 = chGuard.checkAndRecordCall({ senderBotId: 'B', targetBotId: 'A', activeChain: c1.nextChain, allowDirectContinuation: false })
    if (!c2.allowed) throw new Error('expected allowed')
    const c3 = chGuard.checkAndRecordCall({ senderBotId: 'A', targetBotId: 'B', activeChain: c2.nextChain, allowDirectContinuation: false })
    expect(c3).toMatchObject({ allowed: false, code: 'cycle_detected' })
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

  it('supports custom and high safe-integer hop limits with refusal messages naming N', () => {
    const oneHop = new BotCommunicationGuard({ maxHops: 1 })
    const h1 = oneHop.checkAndRecordCall({ senderBotId: 'b0', targetBotId: 'b1' })
    expect(h1.allowed).toBe(true)
    if (!h1.allowed) return
    const h2 = oneHop.checkAndRecordCall({ senderBotId: 'b1', targetBotId: 'b2', activeChain: h1.nextChain })
    expect(h2).toMatchObject({ allowed: false, code: 'depth_cap' })
    if (!h2.allowed) expect(h2.reason).toContain('1 hop')
    expect(oneHop.getUsage('b1').callsUsed).toBe(0)

    const eightHops = new BotCommunicationGuard({ maxHops: 8, maxCallsPerHour: 50 })
    let chain = null
    for (let hop = 1; hop <= 8; hop++) {
      const res = eightHops.checkAndRecordCall({ senderBotId: `n${hop - 1}`, targetBotId: `n${hop}`, activeChain: chain })
      expect(res.allowed).toBe(true)
      if (!res.allowed) return
      expect(res.nextChain.hops).toBe(hop)
      chain = res.nextChain
    }
    const hop9 = eightHops.checkAndRecordCall({ senderBotId: 'n8', targetBotId: 'n9', activeChain: chain })
    expect(hop9).toMatchObject({ allowed: false, code: 'depth_cap' })
    if (!hop9.allowed) expect(hop9.reason).toContain('8 hops')
    expect(eightHops.getUsage('n8').callsUsed).toBe(0)

    const hugeGuard = new BotCommunicationGuard({ maxHops: Number.MAX_SAFE_INTEGER })
    expect(hugeGuard.maxHops).toBe(Number.MAX_SAFE_INTEGER)
    const hugeDecision = hugeGuard.evaluate({
      senderBotId: 'a',
      targetBotId: 'b',
      activeChain: { chainId: 'huge', hops: 1_000_000, path: ['x', 'a'] },
    })
    expect(hugeDecision.allowed).toBe(true)
  })

  it('treats maxHops === 0 as unlimited chain depth while still enforcing self-send, cycles, fan-out, and budgets', () => {
    const guard = new BotCommunicationGuard({
      maxHops: 0,
      maxCallsPerHour: 20,
      maxTokensPerHour: 5_000,
      maxChannelFanout: 2,
    })
    expect(guard.maxHops).toBe(0)

    // Chains beyond 5 hops succeed across direct, batch, and system-inbound checks.
    let chain = null
    for (let hop = 1; hop <= 8; hop++) {
      const res = guard.checkAndRecordCall({ senderBotId: `u${hop - 1}`, targetBotId: `u${hop}`, activeChain: chain })
      expect(res.allowed).toBe(true)
      if (!res.allowed) return
      expect(res.nextChain.hops).toBe(hop)
      chain = res.nextChain
    }

    const batchHop9 = guard.checkAndRecordBatchCall({
      senderBotId: 'u8',
      targetBotIds: ['u9'],
      activeChain: chain,
    })
    expect(batchHop9.allowed).toBe(true)
    if (!batchHop9.allowed) return
    expect(batchHop9.hops).toBe(9)

    const sysHop10 = guard.checkAndRecordSystemInbound({
      targetBotId: 'u10',
      activeChain: batchHop9.nextChainsByTarget.get('u9'),
    })
    expect(sysHop10.allowed).toBe(true)
    if (!sysHop10.allowed) return
    expect(sysHop10.nextChain.hops).toBe(10)

    // Self-send, forwarding ring cycle, fan-out cap, and budgets remain enforced even with maxHops === 0.
    expect(guard.evaluate({ senderBotId: 'u0', targetBotId: 'u0' })).toMatchObject({
      allowed: false,
      code: 'self_message',
    })
    const ring = guard.evaluate({
      senderBotId: 'A',
      targetBotId: 'B',
      activeChain: { chainId: 'ring', hops: 12, path: ['A', 'B', 'C', 'A'] },
      allowDirectContinuation: true,
    })
    expect(ring).toMatchObject({ allowed: false, code: 'cycle_detected' })

    const fanout = guard.evaluateBatch({
      senderBotId: 'owner',
      targetBotIds: ['w1', 'w2', 'w3'],
      activeChain: { chainId: 'fan', hops: 12, path: ['x', 'owner'] },
    })
    expect(fanout).toMatchObject({ allowed: false, code: 'fanout_cap' })

    const tightBudget = new BotCommunicationGuard({ maxHops: 0, maxCallsPerHour: 1, maxTokensPerHour: 50 })
    expect(tightBudget.checkAndRecordCall({ senderBotId: 'a', targetBotId: 'b', estimatedTokens: 20 }).allowed).toBe(true)
    expect(tightBudget.checkAndRecordCall({ senderBotId: 'a', targetBotId: 'c', estimatedTokens: 20 })).toMatchObject({
      allowed: false,
      code: 'call_budget_exceeded',
    })
  })

  it('updates maxHops live via setMaxHops without resetting hourly call or token usage', () => {
    const guard = new BotCommunicationGuard({ maxHops: 2, maxCallsPerHour: 5, maxTokensPerHour: 1_000 })
    const h1 = guard.checkAndRecordCall({ senderBotId: 'a', targetBotId: 'b', estimatedTokens: 120 })
    expect(h1.allowed).toBe(true)
    if (!h1.allowed) return
    const h2 = guard.checkAndRecordCall({ senderBotId: 'b', targetBotId: 'c', activeChain: h1.nextChain, estimatedTokens: 80 })
    expect(h2.allowed).toBe(true)
    if (!h2.allowed) return

    // Hop 3 is refused while maxHops === 2.
    expect(guard.evaluate({ senderBotId: 'c', targetBotId: 'd', activeChain: h2.nextChain })).toMatchObject({
      allowed: false,
      code: 'depth_cap',
    })

    // Raising to 0 (unlimited) allows hop 3 immediately and preserves usage counters.
    guard.setMaxHops(0)
    expect(guard.maxHops).toBe(0)
    expect(guard.getUsage('a')).toMatchObject({ callsUsed: 1, tokensUsed: 120 })
    expect(guard.getUsage('b')).toMatchObject({ callsUsed: 1, tokensUsed: 80 })
    const h3 = guard.checkAndRecordCall({ senderBotId: 'c', targetBotId: 'd', activeChain: h2.nextChain, estimatedTokens: 50 })
    expect(h3.allowed).toBe(true)
    if (!h3.allowed) return

    // Lowering to 3 immediately refuses hop 4 while preserving recorded usage.
    guard.setMaxHops(3)
    expect(guard.maxHops).toBe(3)
    expect(guard.getUsage('a')).toMatchObject({ callsUsed: 1, tokensUsed: 120 })
    expect(guard.getUsage('c')).toMatchObject({ callsUsed: 1, tokensUsed: 50 })
    const h4 = guard.evaluate({ senderBotId: 'd', targetBotId: 'e', activeChain: h3.nextChain })
    expect(h4).toMatchObject({ allowed: false, code: 'depth_cap' })
    if (!h4.allowed) expect(h4.reason).toContain('3 hops')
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
    expect(formatOriginPrompt('Please check tests', botOrigin, chain, 12)).toContain('hop 2/12')
    const unlimitedDirect = formatOriginPrompt('Please check tests', botOrigin, chain, 0)
    expect(unlimitedDirect).toContain('hop 2')
    expect(unlimitedDirect).not.toContain('hop 2/0')
    const unlimitedReply = formatOriginPrompt(
      'Done',
      { kind: 'bot', botId: 'arch-1', botName: 'Architect', directKind: 'reply', replyTo: { messageId: '7' } },
      { chainId: 'chain-1', hops: 7, path: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] },
      0,
    )
    expect(unlimitedReply).toContain('hop 7')
    expect(unlimitedReply).not.toContain('hop 7/0')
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

  it('documents direct respond_to_message obligation in AGENTS.md, tool metadata, and direct vs channel active bot-turn persona prompts', () => {
    const agentsMd = renderBotAgentsMd({
      id: 'comm-1',
      name: 'Comm Bot',
      createdAt: Date.UTC(2026, 11, 20),
      about: '',
    })
    expect(agentsMd).toContain('## Bot-to-bot messaging')
    expect(agentsMd).toContain('message_bot')
    expect(agentsMd).toContain('respond_to_message')
    expect(agentsMd).toContain('noResponse')
    expect(agentsMd).not.toContain('list_bots')
    expect(agentsMd).not.toContain("scope: 'peers'")
    expect(agentsMd).not.toContain("scope: 'all'")
    expect(agentsMd).not.toContain('hop limit')
    expect(agentsMd).not.toContain('Available peer bots:')
    expect(agentsMd).not.toContain('Active turn: replying to a bot-origin message')

    const basePrompt = renderBotTurnInstructions()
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
    expect(msgTool.description).not.toMatch(/max 5/i)
    expect(msgTool.description).toMatch(/0\s*=\s*unlimited/i)
    expect(msgTool.description).toMatch(/cycle detection/i)
    expect(msgTool.description).toMatch(/hourly per-bot budget/i)
    expect(msgTool.description).toMatch(/top-level peer/i)
    expect(msgTool.description).toMatch(/post_team_message/i)
    expect(msgTool.description).toMatch(/respond_to_message/i)

    const postTeamTool = createPostTeamMessageTool({
      postTeamMessage: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })
    expect(postTeamTool.description).not.toMatch(/max 5/i)
    expect(postTeamTool.description).toMatch(/hop limit/i)
    expect(postTeamTool.description).toMatch(/0\s*=\s*unlimited/i)

    const respondTool = createRespondToMessageTool({
      respondToMessage: async () => ({ ok: false, code: 'no_obligation', reason: 'unused' }),
    })
    expect(respondTool.description).toMatch(/noResponse/i)
    expect(respondTool.description).toMatch(/quotedMessageId/i)
    expect(respondTool.description).toMatch(/does not accept botId/i)
    expect(toolSummary('respond_to_message', { noResponse: true })).toBe('no response')
    expect(toolSummary('respond_to_message', { text: 'All good', quotedMessageId: 7 })).toBe('All good (quoting #7)')

    // Direct bot-origin turn instructions mandate respond_to_message / noResponse: true (NOT "Answer once directly; do NOT call message_bot").
    const directReplyPrompt = renderBotTurnInstructions({
      activeBotOrigin: { botId: 'arch-1', botName: 'Architect', hops: 1, maxHops: 5, messageId: '42' },
    })
    expect(directReplyPrompt).toContain('## Active turn: replying to a bot-origin message')
    expect(directReplyPrompt).toContain('quotedMessageId: 42')
    expect(directReplyPrompt).toContain('respond_to_message')
    expect(directReplyPrompt).toContain('noResponse: true')
    expect(directReplyPrompt).not.toContain('Do NOT call `message_bot`')
    expect(directReplyPrompt).not.toContain('## Bot-to-bot messaging')

    // Team bot-origin turn instructions require respond_to_team_message (NOT respond_to_message).
    const teamReplyPrompt = renderBotTurnInstructions({
      activeBotOrigin: { botId: 'arch-1', botName: 'Architect', hops: 1, maxHops: 5, teamId: 'arch-1', teamSeq: 3 },
    })
    expect(teamReplyPrompt).toContain('read_team')
    expect(teamReplyPrompt).toContain('respond_to_team_message')
    expect(teamReplyPrompt).not.toContain('`respond_to_message`')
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
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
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
            expect(message).toContain('<turn-instructions>')
            expect(message).toContain('Active turn: replying to a bot-origin message')
            expect(message).toContain('respond_to_message')
            expect(message).toContain('noResponse: true')
            await callTool('respond_to_message', { noResponse: true })
            emit({ type: 'text', delta: 'Status is green.' })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
            return
          }
          expect(message).not.toContain('<turn-instructions>')
          expect(message).not.toContain('Active turn: replying to a bot-origin message')
          emit({ type: 'text', delta: 'Normal user reply.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        }
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: <K extends 'bots:event' | 'bots:conversation-cleared' | 'bots:team' | 'bots:list' | 'bots:attachments' | 'bots:knowledge' | 'bots:pins' | 'bots:metrics'>(event: K, payload: AppEvents[K]) => {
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

  it('applies profile messageMaxHops from initialBotsSettings and syncBotsSettings live without restart or resetting hourly usage', async () => {
    const dataDir = await makeTempDir('opengit-bot-live-hops-')
    const deliveredPrompts: Array<{ botId: string; message: string }> = []
    const toolErrors: string[] = []
    let botIds: string[] = []
    let mode: 'chain' | 'budget-check' = 'chain'

    const fake = createFakeBotBackend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        deliveredPrompts.push({ botId: sessionId, message })
        if (mode === 'chain' && message.includes('LIVE_CHAIN:')) {
          const idx = botIds.indexOf(sessionId)
          if (idx >= 0 && idx < botIds.length - 1) {
            const res = await callTool('message_bot', { botId: botIds[idx + 1], text: `LIVE_CHAIN:${idx + 1}` })
            if (res.isError) toolErrors.push(res.text)
          }
        } else if (mode === 'budget-check' && sessionId === botIds[0]) {
          const res = await callTool('message_bot', { botId: botIds[1], text: 'BUDGET_AFTER_SYNC' })
          if (res.isError) toolErrors.push(res.text)
        }
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    // Start with initialBotsSettings.messageMaxHops = 2 (no communicationGuard.maxHops override) and tight call budget (2/hour).
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, messageMaxHops: 2 },
      communicationGuard: { maxCallsPerHour: 2 },
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    for (let i = 0; i < 8; i++) {
      const created = await manager.api.create({ name: `LiveHop ${i}`, about: '' })
      botIds.push(created.id)
    }

    // 1. With messageMaxHops = 2, chain stops at hop 2 (hop 3 refused naming 2) and bot0 uses 1/2 hourly calls.
    await manager.api.prompt(botIds[0], 'LIVE_CHAIN:0')
    await waitFor(
      () => toolErrors.length,
      (len) => len >= 1,
    )
    expect(toolErrors[0]).toMatch(/depth limit \(2\)|maximum chain depth of 2 hops/i)
    expect(deliveredPrompts.some((p) => p.botId === botIds[2] && p.message.includes('hop 2/2'))).toBe(true)
    expect(deliveredPrompts.some((p) => p.botId === botIds[3])).toBe(false)

    // 2. Live sync to messageMaxHops = 0 (unlimited) allows a 7-hop chain immediately without restart and omits /0 in prompts.
    toolErrors.length = 0
    manager.syncBotsSettings({ ...DEFAULT_BOTS_SETTINGS, messageMaxHops: 0 })
    await manager.api.prompt(botIds[0], 'LIVE_CHAIN:0')
    await waitFor(
      () => deliveredPrompts.some((p) => p.botId === botIds[7]),
      (reached) => reached === true,
    )
    expect(toolErrors).toHaveLength(0)
    const hop7Prompt = deliveredPrompts.find((p) => p.botId === botIds[7])?.message ?? ''
    expect(hop7Prompt).toContain('hop 7')
    expect(hop7Prompt).not.toContain('hop 7/0')

    // 3. Hourly usage counters were NOT reset by syncBotsSettings: bot0 has now made 2/2 calls, so a 3rd call is refused by call budget.
    mode = 'budget-check'
    manager.syncBotsSettings({ ...DEFAULT_BOTS_SETTINGS, messageMaxHops: 10 })
    await manager.api.prompt(botIds[0], 'CHECK_BUDGET')
    await waitFor(
      () => toolErrors.length,
      (len) => len >= 1,
    )
    expect(toolErrors[0]).toMatch(/budget/i)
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
    expect(formatOriginPrompt('Hello user', { kind: 'user' }, undefined, 5, { messageId: '42' })).toBe(
      '[Message from the user:]\n\nHello user',
    )
    expect(formatOriginPrompt('Hello plain', undefined, undefined, 5, { messageId: '42' })).toBe(
      '[Message from the user:]\n\nHello plain',
    )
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
        if (sessionId === botAId && message.includes('QUOTE_USER_MSG')) {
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
        if (sessionId === botAId && message.includes('QUOTE_SELF_AND_C_AND_ATT')) {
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
        if (sessionId === botAId && message.includes('RUN_INVALID_QUOTES')) {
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
        if (sessionId === botAId && message.includes('SEND_VALID_AFTER_FAILURES')) {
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
          const payload = message.replace(/^\[Message from the user:\]\n\n/, '')
          await callTool('message_bot', { botId: botBId, text: payload })
          emit({ type: 'text', delta: `Sent: ${payload}` })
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
      () =>
        fake.promptCalls.some(
          (c) => c.sessionId === botB.id && c.message === '[Message from the user:]\n\nHOLD_USER_TURN',
        ),
      Boolean,
    )
    // Verify user-origin prompt receives explicit user attribution wrapper (without message #id).
    expect(
      fake.promptCalls.some(
        (c) => c.sessionId === botB.id && c.message === '[Message from the user:]\n\nHOLD_USER_TURN',
      ),
    ).toBe(true)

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

describe('Explicit direct bot-to-bot messaging with required responses (issue #169)', () => {
  it('enforces pending response obligation via beforeSettle with bounded reminders (max 2), ignores plain text, and clears on error/abort/shutdown', async () => {
    const dataDir = await makeTempDir('opengit-direct-obl-')
    let parentId = ''
    let childId = ''
    let peerId = ''
    let childMode: 'remind-once-then-reply' | 'refuse-all' | 'error-turn' | 'abort-turn' = 'remind-once-then-reply'
    let parentReceivedReply = ''
    const parentNoRespState: { res: { text: string; isError?: boolean } | null } = { res: null }
    const childSteps: Array<{ stepIndex: number; isContinuation: boolean; message: string }> = []

    const fake = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool, stepIndex, isContinuation }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === parentId) {
          const sendDirectMatch = /SEND_DIRECT:([\s\S]+)/.exec(message)
          if (sendDirectMatch) {
            const payload = sendDirectMatch[1]
            await callTool('message_bot', { botId: childId, text: payload })
            emit({ type: 'text', delta: 'Sent direct message to child.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('EXPLICIT_REPLY_AFTER_REMINDER')) {
            parentReceivedReply = message
            // Receiving a respond_to_message reply creates a response obligation on the parent too -> close with noResponse: true!
            parentNoRespState.res = await callTool('respond_to_message', { noResponse: true })
            emit({ type: 'text', delta: 'Acknowledged silently.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          // Calling respond_to_message on a normal user turn must return a clear error.
          if (message.includes('TRY_RESPOND_NO_OBLIGATION')) {
            const errRes = await callTool('respond_to_message', { text: 'Not pending' })
            expect(errRes.isError).toBe(true)
            expect(errRes.text).toMatch(/no pending direct bot message/i)
            emit({ type: 'text', delta: 'Checked no obligation.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        if (sessionId === childId) {
          childSteps.push({ stepIndex, isContinuation, message })
          if (childMode === 'remind-once-then-reply') {
            if (stepIndex === 0) {
              // Plain assistant text MUST NOT satisfy the obligation!
              emit({ type: 'text', delta: 'Plain text only — forgot respond_to_message.' })
              emit({ type: 'message_end' })
              return 'completed'
            }
            // Also test invalid args fail without satisfying obligation, then valid reply succeeds!
            const bothRes = await callTool('respond_to_message', { text: 'oops', noResponse: true })
            expect(bothRes.isError).toBe(true)
            const arbitraryBotRes = await callTool('respond_to_message', { botId: peerId, text: 'hack' })
            expect(arbitraryBotRes.isError).toBe(true)
            expect(arbitraryBotRes.text).toMatch(/does not accept botId/i)
            const replyRes = await callTool('respond_to_message', { text: 'EXPLICIT_REPLY_AFTER_REMINDER' })
            expect(replyRes.isError).toBe(false)
            // Calling respond_to_message a second time in the same turn returns clear error.
            const dupRes = await callTool('respond_to_message', { noResponse: true })
            expect(dupRes.isError).toBe(true)
            expect(dupRes.text).toMatch(/already been responded to/i)
            emit({ type: 'text', delta: 'Delivered explicit reply.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (childMode === 'refuse-all') {
            emit({ type: 'text', delta: `Plain refusal step ${stepIndex}` })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (childMode === 'error-turn') {
            emit({ type: 'message_end', error: 'Simulated model error' })
            return 'error'
          }
          if (childMode === 'abort-turn') {
            emit({ type: 'text', delta: 'Partial before abort' })
            return 'aborted'
          }
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      maxDirectResponseReminders: 2,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const parent = await manager.api.create({ name: 'Parent Bot', about: '' })
    const child = await manager.api.create({ name: 'Sub Bot', about: '', parentBotId: parent.id })
    const peer = await manager.api.create({ name: 'Peer Bot', about: '' })
    parentId = parent.id
    childId = child.id
    peerId = peer.id

    // 1. No obligation on normal user prompt.
    await manager.api.prompt(parent.id, 'TRY_RESPOND_NO_OBLIGATION')
    await waitFor(async () => (await manager.api.list()).bots.find((b) => b.id === parent.id), (b) => Boolean(b && !b.busy))

    // 2. Direct message -> plain text triggers reminder 1 -> respond_to_message routes to parent -> parent gets obligation and closes with noResponse: true.
    childMode = 'remind-once-then-reply'
    await manager.api.prompt(parent.id, 'SEND_DIRECT:First task')
    await waitFor(() => Boolean(parentNoRespState.res), Boolean)

    expect(childSteps).toHaveLength(2)
    expect(childSteps[0].isContinuation).toBe(false)
    expect(childSteps[1].isContinuation).toBe(true)
    expect(childSteps[1].message).toContain('Reminder (1/2)')
    expect(childSteps[1].message).toContain('respond_to_message')
    expect(parentReceivedReply).toContain('EXPLICIT_REPLY_AFTER_REMINDER')
    expect(parentNoRespState.res?.isError).toBe(false)
    expect(parentNoRespState.res?.text).toContain('no response')

    // Zero automatic sub-bot-settle, zero channel-settle, zero channel message.posted or bot.turn.settled!
    const db = manager.getDb()!
    expect(db.listMessages(parent.id).some((m) => m.role === 'system')).toBe(false)
    expect(db.listMessages(parent.id).some((m) => m.payload.includes('Plain text only'))).toBe(false)
    const teamEvents = (await manager.api.getTeam(parent.id)).events
    expect(teamEvents.filter((e) => e.type === 'message.posted' || e.type === 'bot.turn.settled')).toHaveLength(0)

    // 3. Refusing model is bounded at max 2 reminders (3 total steps: initial + reminder 1 + reminder 2) then fail-safe settles.
    childSteps.length = 0
    childMode = 'refuse-all'
    await manager.api.prompt(parent.id, 'SEND_DIRECT:Stubborn task')
    await waitFor(() => childSteps.length >= 3, Boolean)
    await new Promise((r) => setTimeout(r, 40))
    expect(childSteps).toHaveLength(3)
    expect(childSteps[1].message).toContain('Reminder (1/2)')
    expect(childSteps[2].message).toContain('Reminder (2/2)')

    // 4. Error turn is exempt (0 reminders, clears obligation).
    childSteps.length = 0
    childMode = 'error-turn'
    await manager.api.prompt(parent.id, 'SEND_DIRECT:Error task')
    await waitFor(() => childSteps.length >= 1, Boolean)
    await new Promise((r) => setTimeout(r, 40))
    expect(childSteps).toHaveLength(1)

    // 5. Aborted turn is exempt (0 reminders, clears obligation).
    childSteps.length = 0
    childMode = 'abort-turn'
    await manager.api.prompt(parent.id, 'SEND_DIRECT:Abort task')
    await waitFor(() => childSteps.length >= 1, Boolean)
    await new Promise((r) => setTimeout(r, 40))
    expect(childSteps).toHaveLength(1)
    expect(formatDirectResponseObligationReminder({ senderBotId: parent.id, senderBotName: 'Parent Bot', inboundMessageId: '9', attempt: 1, maxAttempts: 2 })).toContain('quotedMessageId: 9')
  })

  it('supports explicit A->B->A->B parent/sub-bot task/question/answer/result exchange with quotedMessageId propagation, trace lineage, and hop-cap enforcement', async () => {
    const dataDir = await makeTempDir('opengit-direct-exchange-')
    let parentId = ''
    let subId = ''
    const transcriptLog: string[] = []
    let finalParentReplyMessageId = 0
    let hopCapBlockedReason = ''

    const fake = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === parentId) {
          if (message.includes('START_EXCHANGE')) {
            transcriptLog.push('parent:send-task')
            const r = await callTool('message_bot', { botId: subId, text: 'TASK: deploy release v2' })
            expect(r.isError).toBe(false)
            emit({ type: 'text', delta: 'Assigned task.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('QUESTION: staging or prod?')) {
            transcriptLog.push('parent:answer-question')
            const m = /message #(\d+)/.exec(message)
            expect(m).not.toBeNull()
            // Hop 3: A -> B again (explicit continuation allowed!) with quotedMessageId!
            const r = await callTool('respond_to_message', {
              text: 'ANSWER: deploy to staging first.',
              quotedMessageId: Number(m![1]),
            })
            expect(r.isError).toBe(false)
            emit({ type: 'text', delta: 'Answered sub-bot question.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('RESULT: staging deployed')) {
            transcriptLog.push('parent:close-no-response')
            const m = /message #(\d+)/.exec(message)
            finalParentReplyMessageId = Number(m![1])
            const r = await callTool('respond_to_message', { noResponse: true })
            expect(r.isError).toBe(false)
            emit({ type: 'text', delta: 'Release complete.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('HOP_CAP_PING')) {
            // Keep bouncing until hop cap is hit, then close cleanly with noResponse: true (which MUST stay allowed at hop cap!).
            const r = await callTool('respond_to_message', { text: 'HOP_CAP_PING' })
            if (r.isError) {
              hopCapBlockedReason = r.text
              const closeRes = await callTool('respond_to_message', { noResponse: true })
              expect(closeRes.isError).toBe(false)
            }
            emit({ type: 'text', delta: 'Ping step.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('START_HOP_CAP')) {
            await callTool('message_bot', { botId: subId, text: 'HOP_CAP_PING' })
            emit({ type: 'text', delta: 'Started hop cap test.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        if (sessionId === subId) {
          if (message.includes('TASK: deploy release v2')) {
            transcriptLog.push('sub:ask-question')
            const m = /message #(\d+)/.exec(message)
            expect(m).not.toBeNull()
            // Verify invalid quotedMessageId fails without satisfying obligation.
            const badQuote = await callTool('respond_to_message', { text: 'Bad quote', quotedMessageId: 99999 })
            expect(badQuote.isError).toBe(true)
            // Hop 2: B -> A clarifying question quoting parent's task message!
            const r = await callTool('respond_to_message', {
              text: 'QUESTION: staging or prod?',
              quotedMessageId: Number(m![1]),
            })
            expect(r.isError).toBe(false)
            emit({ type: 'text', delta: 'Asked parent.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('ANSWER: deploy to staging first.')) {
            transcriptLog.push('sub:send-result')
            const m = /message #(\d+)/.exec(message)
            // Hop 4: B -> A final result quoting parent's answer!
            const r = await callTool('respond_to_message', {
              text: 'RESULT: staging deployed',
              quotedMessageId: Number(m![1]),
            })
            expect(r.isError).toBe(false)
            emit({ type: 'text', delta: 'Reported result.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('HOP_CAP_PING')) {
            const r = await callTool('respond_to_message', { text: 'HOP_CAP_PING' })
            if (r.isError) {
              hopCapBlockedReason = r.text
              const closeRes = await callTool('respond_to_message', { noResponse: true })
              expect(closeRes.isError).toBe(false)
            }
            emit({ type: 'text', delta: 'Sub ping step.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        emit({ type: 'text', delta: 'Idle' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      communicationGuard: { maxHops: 5, maxCallsPerHour: 20, maxTokensPerHour: 50_000 },
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const parent = await manager.api.create({ name: 'Coordinator', about: '' })
    const sub = await manager.api.create({ name: 'Deployer', about: '', parentBotId: parent.id })
    parentId = parent.id
    subId = sub.id

    await manager.api.prompt(parent.id, 'START_EXCHANGE')
    await waitFor(() => finalParentReplyMessageId > 0, Boolean)

    expect(transcriptLog).toEqual([
      'parent:send-task',
      'sub:ask-question',
      'parent:answer-question',
      'sub:send-result',
      'parent:close-no-response',
    ])

    // Verify quotedMessageId propagation & chain hops (hop 4) on parent's final inbound direct reply.
    const db = manager.getDb()!
    const parentFinalRow = db.listMessages(parent.id).find((m) => m.id === finalParentReplyMessageId)!
    const parsed = JSON.parse(parentFinalRow.payload) as {
      origin?: { kind: string; botId?: string; teamId?: string }
      chain?: { hops: number; path: string[] }
      quote?: { excerpt: string; sourceBotId?: string; authorBotId?: string }
    }
    expect(parsed.origin).toMatchObject({ kind: 'bot', botId: sub.id })
    expect(parsed.origin?.teamId).toBeUndefined()
    expect(parsed.chain?.hops).toBe(4)
    expect(parsed.chain?.path).toEqual([parent.id, sub.id, parent.id, sub.id, parent.id])
    expect(parsed.quote?.excerpt).toContain('ANSWER: deploy to staging first.')
    expect(parsed.quote?.sourceBotId).toBe(sub.id)
    expect(parsed.quote?.authorBotId).toBe(parent.id)

    // Zero channel events (no message.posted, no bot.turn.settled) and zero sub-bot-settle system messages.
    expect(db.listMessages(parent.id).some((m) => m.role === 'system')).toBe(false)
    const teamEvents = (await manager.api.getTeam(parent.id)).events
    expect(teamEvents.filter((e) => e.type === 'message.posted' || e.type === 'bot.turn.settled')).toHaveLength(0)

    // Verify loop cap (5-hop depth cap) still terminates an unbounded direct exchange and allows closing via noResponse: true.
    await manager.api.prompt(parent.id, 'START_HOP_CAP')
    await waitFor(() => hopCapBlockedReason.length > 0, Boolean)
    expect(hopCapBlockedReason).toMatch(/depth limit|maximum chain depth/i)
  })

  it('enforces respond_to_channel_message on channel turns (rejecting respond_to_message) and supports silent routine wakes + explicit monitoring alert to parent', async () => {
    const dataDir = await makeTempDir('opengit-monitor-sub-')
    let parentId = ''
    let monitorId = ''
    let detectFailure = false
    let alertReceivedByParent = false
    let channelRespondErr = ''
    const monitorSteps: string[] = []

    const fake = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === parentId) {
          if (message.includes('POST_CHANNEL_PING')) {
            await callTool('post_team_message', { text: '@"CI Monitor" Team check-in' })
            emit({ type: 'text', delta: 'Posted to team.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('ALERT: PR #42 pipeline failed')) {
            alertReceivedByParent = true
            // Parent received direct alert -> must satisfy its response obligation (close with noResponse: true).
            const res = await callTool('respond_to_message', { noResponse: true })
            expect(res.isError).toBe(false)
            emit({ type: 'text', delta: 'Noted pipeline alert.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        if (sessionId === monitorId) {
          monitorSteps.push(message)
          if (message.includes('Team check-in')) {
            // Team turn rejects respond_to_message with a cross-tool hint and requires respond_to_team_message!
            const wrongToolRes = await callTool('respond_to_message', { noResponse: true })
            expect(wrongToolRes.isError).toBe(true)
            channelRespondErr = wrongToolRes.text
            const okTeamClose = await callTool('respond_to_team_message', { noResponse: true })
            expect(okTeamClose.isError).toBe(false)
            emit({ type: 'text', delta: 'Team check complete.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('CHECK_PIPELINES')) {
            if (detectFailure) {
              const alertRes = await callTool('message_bot', {
                botId: parentId,
                text: 'ALERT: PR #42 pipeline failed',
              })
              expect(alertRes.isError).toBe(false)
            }
            emit({ type: 'text', delta: detectFailure ? 'Alerted parent.' : 'All pipelines green.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const parent = await manager.api.create({ name: 'Release Lead', about: '' })
    const monitor = await manager.api.create({ name: 'CI Monitor', about: 'Monitors PR pipelines.', parentBotId: parent.id })
    parentId = parent.id
    monitorId = monitor.id

    const db = manager.getDb()!
    const nowTs = Date.now()
    db.createRoutine({
      id: 'rtn-ci',
      botId: monitor.id,
      name: 'Check PR pipelines',
      instructions: 'CHECK_PIPELINES',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '*/5 * * * *',
      enabled: true,
      nextRunAt: nowTs + 300_000,
      createdAt: nowTs,
      updatedAt: nowTs,
    })

    // 1. Routine wake with no failure -> settles silently with ZERO reminders, ZERO parent messages, and ZERO channel events!
    detectFailure = false
    db.createRoutineRun({
      id: 'run-clean-1',
      routineId: 'rtn-ci',
      scheduledFor: nowTs,
      attempt: 1,
      maxAttempts: 1,
      status: 'running',
      triggerKind: 'scheduled',
      startedAt: nowTs,
    })
    const cleanRun = await manager.deliverRoutineTrigger({
      botId: monitor.id,
      routineId: 'rtn-ci',
      runId: 'run-clean-1',
      text: 'CHECK_PIPELINES',
      origin: {
        kind: 'system',
        source: 'routine',
        label: 'Routine · Check PR pipelines',
        routineId: 'rtn-ci',
        routineName: 'Check PR pipelines',
        runId: 'run-clean-1',
        attempt: 1,
        maxAttempts: 1,
        scheduleLabel: 'every 5m',
        scheduledFor: nowTs,
        timezone: 'UTC',
        triggerKind: 'scheduled',
      },
      attempt: 1,
      maxAttempts: 1,
      scheduledFor: nowTs,
      triggerKind: 'scheduled',
    })
    expect(['dispatched', 'queued']).toContain(cleanRun.status)
    await waitFor(() => monitorSteps.some((s) => s.includes('CHECK_PIPELINES')), Boolean)
    await new Promise((r) => setTimeout(r, 60))

    expect(monitorSteps).toHaveLength(1) // No reminder continuations!
    expect(db.listMessages(parent.id)).toHaveLength(0) // No parent notification!
    expect((await manager.api.getTeam(parent.id)).events.filter((e) => e.type === 'bot.turn.settled')).toHaveLength(0)

    // 2. Routine wake WITH failure -> explicitly calls message_bot to parent -> parent receives direct alert and satisfies obligation!
    detectFailure = true
    db.createRoutineRun({
      id: 'run-fail-2',
      routineId: 'rtn-ci',
      scheduledFor: nowTs + 300_000,
      attempt: 1,
      maxAttempts: 1,
      status: 'running',
      triggerKind: 'scheduled',
      startedAt: nowTs + 300_000,
    })
    const alertRun = await manager.deliverRoutineTrigger({
      botId: monitor.id,
      routineId: 'rtn-ci',
      runId: 'run-fail-2',
      text: 'CHECK_PIPELINES',
      origin: {
        kind: 'system',
        source: 'routine',
        label: 'Routine · Check PR pipelines',
        routineId: 'rtn-ci',
        routineName: 'Check PR pipelines',
        runId: 'run-fail-2',
        attempt: 1,
        maxAttempts: 1,
        scheduleLabel: 'every 5m',
        scheduledFor: nowTs + 300_000,
        timezone: 'UTC',
        triggerKind: 'scheduled',
      },
      attempt: 1,
      maxAttempts: 1,
      scheduledFor: nowTs + 300_000,
      triggerKind: 'scheduled',
    })
    expect(['dispatched', 'queued']).toContain(alertRun.status)
    await waitFor(() => alertReceivedByParent, Boolean)
    // Still zero team events from the direct alert or routine wake!
    expect((await manager.api.getTeam(parent.id)).events.filter((e) => e.type === 'message.posted' || e.type === 'bot.turn.settled')).toHaveLength(0)
    // Persistent monitoring sub-bot is never auto-deleted.
    expect(db.getBot(monitor.id)).not.toBeNull()

    // 3. Team mention turn carries NO direct response obligation (respond_to_message returns error; no reminder continuations).
    const beforeChannelSteps = monitorSteps.length
    await manager.api.prompt(parent.id, 'POST_CHANNEL_PING')
    await waitFor(() => channelRespondErr.length > 0, Boolean)
    await new Promise((r) => setTimeout(r, 40))
    expect(channelRespondErr).toMatch(/respond_to_team_message/i)
    expect(monitorSteps.length - beforeChannelSteps).toBe(1) // Exactly one step, zero reminders!
  })

  it('enforces direct response obligation through real Pi SDK agent_before_settle hook against a local mock OpenAI endpoint', async () => {
    const dataDir = await makeTempDir('opengit-pi-beforesettle-')
    const agentDir = path.join(dataDir, 'agent-runtime')
    let childId = ''
    let childRequestCount = 0
    let sawReminderInPiContext = false
    let parentGotDirectReply = false

    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += String(chunk)
      })
      req.on('end', () => {
        const body = JSON.parse(raw) as {
          messages?: Array<{ role?: string; content?: unknown }>
        }
        const msgs = body.messages ?? []
        const systemText = msgs
          .filter((m) => m.role === 'system')
          .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
          .join('\n')
        const lastMsg = msgs[msgs.length - 1]
        const allText = JSON.stringify(msgs)

        const sendSse = (payloads: unknown[]) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          for (const p of payloads) res.write(`data: ${JSON.stringify(p)}\n\n`)
          res.end('data: [DONE]\n\n')
        }
        const textSse = (text: string) =>
          sendSse([
            { id: 'c1', model: 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
            { id: 'c1', model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ])
        const toolSse = (id: string, name: string, args: Record<string, unknown>) =>
          sendSse([
            {
              id: 'c2',
              model: 'mock-model',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
                  },
                  finish_reason: null,
                },
              ],
            },
            { id: 'c2', model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ])

        if (systemText.includes('You are "Pi Parent"')) {
          if (lastMsg?.role === 'tool') {
            textSse('Parent step complete.')
            return
          }
          if (allText.includes('PI_CHILD_EXPLICIT_REPLY')) {
            parentGotDirectReply = true
            toolSse('tc-parent-close', 'respond_to_message', { noResponse: true })
            return
          }
          toolSse('tc-parent-send', 'message_bot', { botId: childId, text: 'PI_DIRECT_TASK' })
          return
        }

        if (systemText.includes('You are "Pi Child"')) {
          childRequestCount++
          if (lastMsg?.role === 'tool') {
            textSse('Child finished after responding.')
            return
          }
          if (allText.includes('Reminder (1/2)') && allText.includes('respond_to_message')) {
            sawReminderInPiContext = true
            toolSse('tc-child-resp', 'respond_to_message', { text: 'PI_CHILD_EXPLICIT_REPLY' })
            return
          }
          // First attempt: return plain assistant text WITHOUT calling respond_to_message -> Pi SDK agent_before_settle MUST continue with reminder!
          textSse('Plain text that should not settle yet.')
          return
        }

        textSse('Fallback')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closeables.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    )
    const addr = server.address() as { port: number }
    const settings: AiSettings = {
      providers: [
        {
          id: 'mock-pi',
          name: 'Mock Pi',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          apiKey: 'test-key',
          models: [{ id: 'mock-model', name: 'Mock Model', images: false }],
        },
      ],
      defaultModel: { provider: 'mock-pi', id: 'mock-model' },
      chatModel: null,
    }

    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: settings })
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: settings,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const parent = await manager.api.create({ name: 'Pi Parent', about: '' })
    const child = await manager.api.create({ name: 'Pi Child', about: '', parentBotId: parent.id })
    childId = child.id

    await manager.api.prompt(parent.id, 'Start Pi beforeSettle check')
    await waitFor(() => parentGotDirectReply && sawReminderInPiContext, Boolean, 10_000)

    expect(sawReminderInPiContext).toBe(true)
    expect(parentGotDirectReply).toBe(true)
    expect(childRequestCount).toBeGreaterThanOrEqual(3) // plain text -> reminder -> tool call -> post-tool settle
    const db = manager.getDb()!
    // Reminder custom_message (display: false) did NOT pollute child's UI transcript as a user message!
    const childUserMsgs = db.listMessages(child.id).filter((m) => m.role === 'user')
    expect(childUserMsgs).toHaveLength(1)
    expect(childUserMsgs[0].payload).toContain('PI_DIRECT_TASK')
    // Zero automatic system settle messages in parent transcript!
    expect(db.listMessages(parent.id).some((m) => m.role === 'system')).toBe(false)
  }, 15_000)

  it('clears pending response obligation and updates persona prompt when steering a channel or system message over an active direct bot-origin turn', async () => {
    const dataDir = await makeTempDir('opengit-steer-clear-obl-')
    let ownerId = ''
    let subId = ''
    let releaseSubTurn!: () => void
    const subTurnGate = new Promise<void>((resolve) => {
      releaseSubTurn = resolve
    })
    let subStartedDirect = false
    const subSteps: Array<{ stepIndex: number; isContinuation: boolean; message: string }> = []

    const fake = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool, stepIndex, isContinuation }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === ownerId) {
          if (message.includes('SEND_DIRECT')) {
            await callTool('message_bot', { botId: subId, text: 'DIRECT_HELD_TASK' })
            emit({ type: 'text', delta: 'Sent direct task.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('SEND_CHANNEL')) {
            await callTool('post_team_message', { text: '@"Sub Steer" CHANNEL_STEER_MSG' })
            emit({ type: 'text', delta: 'Sent team message.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        if (sessionId === subId) {
          subSteps.push({ stepIndex, isContinuation, message })
          if (message.includes('DIRECT_HELD_TASK')) {
            subStartedDirect = true
            await subTurnGate
            // Steered team message replaced direct obligation with team obligation; satisfy it cleanly.
            const res = await callTool('respond_to_team_message', { noResponse: true })
            expect(res.isError).toBe(false)
          }
          emit({ type: 'text', delta: 'Handled steered team message with respond_to_team_message.' })
          emit({ type: 'message_end' })
          return 'completed'
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const owner = await manager.api.create({ name: 'Owner Steer', about: '' })
    const sub = await manager.api.create({ name: 'Sub Steer', about: '', parentBotId: owner.id })
    ownerId = owner.id
    subId = sub.id

    // 1. Start a direct bot-origin turn on Sub (creates a pending response obligation + direct turn instructions).
    await manager.api.prompt(owner.id, 'SEND_DIRECT')
    await waitFor(() => subStartedDirect, Boolean)
    const subDirectPrompt = fake.promptCalls.find((c) => c.sessionId === sub.id)?.message ?? ''
    expect(subDirectPrompt).toContain('<turn-instructions>')
    expect(subDirectPrompt).toContain('respond_to_message')

    // 2. While Sub is busy on that direct turn, enqueue a channel message and steer it onto Sub.
    await manager.api.prompt(owner.id, 'SEND_CHANNEL')
    await waitFor(
      async () => ((await manager.api.open(sub.id)).transcript.queued ?? []).some((q) => q.text.includes('CHANNEL_STEER_MSG')),
      Boolean,
    )
    const queuedChannel = ((await manager.api.open(sub.id)).transcript.queued ?? []).find(
      (q) => q.text.includes('CHANNEL_STEER_MSG'),
    )!
    await manager.api.steerQueued(sub.id, queuedChannel.id)
    fake.emittersBySession.get(sub.id)!({ type: 'steer_delivered' })

    // Steered team message carries team-turn instructions (respond_to_team_message, no stale respond_to_message).
    expect(fake.steerCalls).toHaveLength(1)
    expect(fake.steerCalls[0].message).toContain('<turn-instructions>')
    expect(fake.steerCalls[0].message).toContain('read_team')
    expect(fake.steerCalls[0].message).toContain('respond_to_team_message')
    expect(fake.steerCalls[0].message).not.toContain('`respond_to_message`')

    // 3. Release the held turn without calling respond_to_message -> must settle cleanly with ZERO reminder continuations!
    releaseSubTurn()
    await waitFor(
      async () => (await manager.api.open(sub.id)).transcript.busy,
      (busy) => !busy,
    )
    expect(subSteps).toHaveLength(1)
    expect(subSteps[0].isContinuation).toBe(false)
  })
})

describe('Direct bot reply semantics (issue #194)', () => {
  it('parses, formats, sanitizes, and renders distinct request vs reply prompts and tool/AGENTS.md guidance without leaking waitTaskId', () => {
    // 1. parseMessageOrigin & parseDirectBotMessageReplyTo preserve new fields and stay backward-compatible with legacy records
    expect(parseMessageOrigin({ kind: 'bot', botId: 'b1', botName: 'Worker' })).toEqual({
      kind: 'bot',
      botId: 'b1',
      botName: 'Worker',
    })
    expect(isDirectBotReplyOrigin({ kind: 'bot', botId: 'b1', botName: 'Worker' })).toBe(false)
    expect(isDirectBotReplyOrigin({ kind: 'bot', botId: 'b1', botName: 'Worker', directKind: 'request' })).toBe(false)
    expect(
      isDirectBotReplyOrigin({ kind: 'bot', botId: 'b1', botName: 'Worker', directKind: 'reply', teamId: 'tm-1' }),
    ).toBe(false)

    const parsedReplyOrigin = parseMessageOrigin({
      kind: 'bot',
      botId: 'b1',
      botName: 'Worker',
      directKind: 'reply',
      replyTo: { messageId: 42, chainId: 'chain-abc' },
    })
    expect(parsedReplyOrigin).toEqual({
      kind: 'bot',
      botId: 'b1',
      botName: 'Worker',
      directKind: 'reply',
      replyTo: { messageId: '42', chainId: 'chain-abc' },
    })
    expect(isDirectBotReplyOrigin(parsedReplyOrigin)).toBe(true)

    // Path-like or control-char values are rejected by replyTo sanitizer
    expect(parseDirectBotMessageReplyTo({ messageId: '/Users/alice/secret', chainId: '/tmp/x' })).toBeUndefined()
    expect(parseDirectBotMessageReplyTo({ messageId: '  17 ', chainId: 'ch-9' })).toEqual({
      messageId: '17',
      chainId: 'ch-9',
    })

    // 2. formatOriginPrompt distinguishes direct replies (with messageId and fallback without messageId) from direct requests
    const chain = { chainId: 'chain-abc', hops: 2, path: ['parent', 'b1', 'parent'] }
    const replyWithRef = formatOriginPrompt('Task complete.', parsedReplyOrigin, chain, 5, { messageId: '99' })
    expect(replyWithRef).toBe(
      '[Direct reply from bot "Worker" (id: b1, message #99, in reply to your message #42, hop 2/5): No acknowledgement required.]\n\nTask complete.',
    )
    const replyFallback = formatOriginPrompt(
      'Task complete.',
      { kind: 'bot', botId: 'b1', botName: 'Worker', directKind: 'reply', replyTo: { chainId: 'chain-abc' } },
      chain,
      5,
      { messageId: '100' },
    )
    expect(replyFallback).toBe(
      '[Direct reply from bot "Worker" (id: b1, message #100, chain chain-abc, hop 2/5) to your earlier message: No acknowledgement required.]\n\nTask complete.',
    )

    // Request wrapper stays unchanged for both explicit directKind:'request' and legacy undefined
    expect(
      formatOriginPrompt('Do work', { kind: 'bot', botId: 'p1', botName: 'Lead', directKind: 'request' }, { chainId: 'c1', hops: 1, path: ['p1', 'b1'] }, 5, { messageId: '12' }),
    ).toBe('[Message from bot "Lead" (id: p1, message #12, hop 1/5):]\n\nDo work')

    // 3. renderBotTurnInstructions clearly states no acknowledgement required on replies vs MUST call respond_to_message on requests
    const replyInstructions = renderBotTurnInstructions({
      activeBotOrigin: {
        botId: 'b1',
        botName: 'Worker',
        hops: 2,
        maxHops: 5,
        messageId: '99',
        directKind: 'reply',
        replyTo: { messageId: '42', chainId: 'chain-abc' },
      },
    })
    expect(replyInstructions).toContain('## Active turn: direct reply from a bot')
    expect(replyInstructions).toContain('quotedMessageId: 99')
    expect(replyInstructions).toContain('No acknowledgement or `respond_to_message` call is required')
    expect(replyInstructions).toContain('courtesy acknowledgements')
    expect(replyInstructions).toContain('message_bot')
    expect(replyInstructions).not.toContain('you MUST call `respond_to_message`')

    const requestInstructions = renderBotTurnInstructions({
      activeBotOrigin: {
        botId: 'p1',
        botName: 'Lead',
        hops: 1,
        maxHops: 5,
        messageId: '12',
        directKind: 'request',
      },
    })
    expect(requestInstructions).toContain('## Active turn: replying to a bot-origin message')
    expect(requestInstructions).toContain('you MUST call `respond_to_message`')
    expect(requestInstructions).toContain('{ noResponse: true }')

    // 4. AI exchange trigger parser recognizes Direct reply wrapper as bot-origin
    const inspectorMsgs = parseExchangeMessages({
      canonicalContext: { messages: [{ role: 'user', content: replyWithRef }] },
      providerPayload: null,
    })
    const triggerSummary = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: inspectorMsgs,
      activeOrigin: parsedReplyOrigin,
    })
    expect(triggerSummary.kind).toBe('bot')
    expect(triggerSummary.originLabel).toBe('Bot: Worker')

    // 5. Remote Web sanitizers preserve directKind & replyTo safely while stripping paths/recipientMessageId
    const sanitizedEvent = sanitizeChatEventForWeb(
      {
        type: 'outgoing_bot_message',
        text: 'Done',
        targetBotId: 'p1',
        targetBotName: 'Lead',
        deliveryStatus: 'delivered',
        toolName: 'respond_to_message',
        directKind: 'reply',
        replyTo: { messageId: '12', chainId: 'chain-abc' },
        recipientMessageId: '99',
      },
      'b1',
    )
    expect(sanitizedEvent.type === 'outgoing_bot_message' && sanitizedEvent.directKind).toBe('reply')
    expect(sanitizedEvent.type === 'outgoing_bot_message' && sanitizedEvent.replyTo).toEqual({
      messageId: '12',
      chainId: 'chain-abc',
    })
    expect('recipientMessageId' in sanitizedEvent).toBe(false)

    const sanitizedTranscript = sanitizeTranscriptForWeb(
      {
        busy: false,
        items: [
          {
            kind: 'user',
            text: 'Done',
            origin: {
              kind: 'bot',
              botId: 'b1',
              botName: 'Worker',
              directKind: 'reply',
              replyTo: { messageId: '42', chainId: 'chain-abc' },
            },
          },
        ],
      },
      'p1',
    )
    const userItem = sanitizedTranscript.items[0]
    expect(userItem.kind === 'user' && userItem.origin?.kind === 'bot' && userItem.origin.directKind).toBe('reply')
    expect(userItem.kind === 'user' && userItem.origin?.kind === 'bot' && userItem.origin.replyTo).toEqual({
      messageId: '42',
      chainId: 'chain-abc',
    })

    // 6. Tool descriptions and AGENTS.md reflect request vs reply contract
    const msgTool = createMessageBotTool({
      dispatchMessage: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
    })
    expect(msgTool.description).toMatch(/direct_wait/i)
    expect(msgTool.description).toMatch(/guaranteed answer/i)
    const respondTool = createRespondToMessageTool({
      respondToMessage: async () => ({ ok: false, code: 'no_obligation', reason: 'unused' }),
    })
    expect(respondTool.description).toMatch(/OPTIONAL/i)
    expect(respondTool.description).toMatch(/no acknowledgement is required/i)
    expect(respondTool.description).toMatch(/no reciprocal direct_wait/i)

    const agentsMd = renderBotAgentsMd({ id: 'b-top', name: 'Top', createdAt: Date.UTC(2026, 11, 29), about: '' })
    expect(agentsMd).toContain('Direct requests (`message_bot`')
    expect(agentsMd).toContain('replies need no acknowledgement')
  })

  it('prevents acknowledgement loops: sub-bot respond_to_message completes parent wait task, creates zero reciprocal wait task, and lets parent settle silently with no second sub-bot wake', async () => {
    const dataDir = await makeTempDir('opengit-direct-reply-no-loop-')
    let parentId = ''
    let subId = ''
    let parentReplyTurnCount = 0
    let subWakeCount = 0
    let parentReplyPrompt = ''
    let parentReplyPersona = ''
    let parentOutgoingMsgId = ''

    const fake = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === parentId) {
          if (message.includes('RUN_CHECK')) {
            const res = await callTool('message_bot', { botId: subId, text: 'Check build status' })
            expect(res.isError).toBe(false)
            parentOutgoingMsgId = String((res.details as { outgoingMessageId?: string })?.outgoingMessageId ?? '')
            emit({ type: 'text', delta: 'Asked Worker to check build.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('BUILD_GREEN_ALL_TESTS_PASS')) {
            parentReplyTurnCount++
            parentReplyPrompt = message
            parentReplyPersona = message
            // Settle with plain assistant text ONLY — NO respond_to_message call!
            emit({ type: 'text', delta: 'Worker confirmed the build is green.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        if (sessionId === subId) {
          subWakeCount++
          if (message.includes('Check build status')) {
            // Reply without quotedMessageId -> reply correlation still works structurally!
            const res = await callTool('respond_to_message', { text: 'BUILD_GREEN_ALL_TESTS_PASS' })
            expect(res.isError).toBe(false)
            emit({ type: 'text', delta: 'Replied to Parent.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const parent = await manager.api.create({ name: 'Main Bot', about: '' })
    const sub = await manager.api.create({ name: 'Worker Bot', about: '', parentBotId: parent.id })
    parentId = parent.id
    subId = sub.id

    await manager.api.prompt(parent.id, 'RUN_CHECK')
    await waitFor(
      async () =>
        parentReplyTurnCount >= 1 &&
        !(await manager.api.open(parent.id)).transcript.busy &&
        !(await manager.api.open(sub.id)).transcript.busy,
      Boolean,
    )
    await new Promise((r) => setTimeout(r, 60))

    // Parent settled in 1 step with ZERO reminders, ZERO outgoing acks, and ZERO second sub-bot wakes!
    expect(parentReplyTurnCount).toBe(1)
    expect(subWakeCount).toBe(1)
    expect(fake.promptCalls.some((c) => c.message.includes('Reminder ('))).toBe(false)

    // Reply prompt & persona identify reply correlation to parent's outgoing message ID and NEVER leak waitTaskId!
    expect(parentOutgoingMsgId).toMatch(/^\d+$/)
    expect(parentReplyPrompt).toContain('[Direct reply from bot "Worker Bot"')
    expect(parentReplyPrompt).toContain(`in reply to your message #${parentOutgoingMsgId}`)
    expect(parentReplyPrompt).toContain('No acknowledgement required.')
    expect(parentReplyPersona).toContain('## Active turn: direct reply from a bot')
    expect(parentReplyPersona).toContain('No acknowledgement or `respond_to_message` call is required')

    const db = manager.getDb()!
    const parentWaits = db.listWaitTasksForOwner(parent.id)
    expect(parentWaits).toHaveLength(1)
    expect(parentWaits[0].status).toBe('completed')
    expect(parentWaits[0].outcome).toBe('replied')
    // waitTaskId must never leak into model-visible prompt or persona text!
    expect(parentReplyPrompt).not.toContain(parentWaits[0].id)
    expect(parentReplyPersona).not.toContain(parentWaits[0].id)
    // ZERO reciprocal wait tasks created for sub-bot!
    expect(db.listWaitTasksForOwner(sub.id)).toHaveLength(0)

    // Parent has only 1 outgoing direct message (the original request), never a courtesy ack!
    const parentDetail = await manager.api.open(parent.id)
    const parentOutgoing = parentDetail.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
    expect(parentOutgoing).toHaveLength(1)
    expect(parentOutgoing[0].kind === 'outgoing_bot_message' && parentOutgoing[0].directKind).toBe('request')
    expect(parentOutgoing[0].kind === 'outgoing_bot_message' && parentOutgoing[0].replyTo).toBeUndefined()

    // Persisted target reply row on parent carries directKind:'reply' and replyTo.messageId === parentOutgoingMsgId (independent of quote!)
    const parentInboundReply = parentDetail.transcript.items.find(
      (i) => i.kind === 'user' && i.text === 'BUILD_GREEN_ALL_TESTS_PASS',
    )
    expect(parentInboundReply?.kind).toBe('user')
    if (parentInboundReply?.kind === 'user') {
      expect(parentInboundReply.quote).toBeUndefined()
      expect(parentInboundReply.origin).toMatchObject({
        kind: 'bot',
        botId: sub.id,
        directKind: 'reply',
        replyTo: { messageId: parentOutgoingMsgId },
      })
    }

    // Persisted outgoing reply row on sub-bot carries directKind:'reply' and replyTo pointing to sub-bot's inbound message ID!
    const subDetail = await manager.api.open(sub.id)
    const subInboundReq = subDetail.transcript.items.find(
      (i): i is Extract<(typeof subDetail.transcript.items)[number], { kind: 'user' }> =>
        i.kind === 'user' && i.text === 'Check build status',
    )
    const subOutgoing = subDetail.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
    expect(subOutgoing).toHaveLength(1)
    if (subOutgoing[0].kind === 'outgoing_bot_message') {
      expect(subOutgoing[0].toolName).toBe('respond_to_message')
      expect(subOutgoing[0].directKind).toBe('reply')
      expect(subOutgoing[0].replyTo?.messageId).toBe(subInboundReq?.id)
      expect(subOutgoing[0].replyTo?.chainId).toBeTruthy()
    }
  })

  it('allows optional respond_to_message continuation on reply turns (with/without quotes, no wait task) while message_bot follow-up creates required obligation and wait task', async () => {
    const dataDir = await makeTempDir('opengit-direct-reply-continue-')
    let parentId = ''
    let subId = ''
    let subOptionalReplyPrompt = ''
    let subOptionalReplySettled = false
    let subFollowupReminderCount = 0
    let subFollowupDone = false
    let subFirstOutgoingId = ''

    const fake = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === parentId) {
          if (message.includes('STEP_1_START')) {
            await callTool('message_bot', { botId: subId, text: 'Initial audit' })
            emit({ type: 'text', delta: 'Started audit.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('AUDIT_DRAFT_READY')) {
            // Optional continuation via respond_to_message WITH quotedMessageId!
            const m = /message #(\d+)/.exec(message)
            const r = await callTool('respond_to_message', {
              text: 'OPTIONAL_NOTE: thanks, also keep logs.',
              ...(m ? { quotedMessageId: Number(m[1]) } : {}),
            })
            expect(r.isError).toBe(false)
            emit({ type: 'text', delta: 'Sent optional note.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('STEP_2_FOLLOWUP_REQUEST')) {
            // New follow-up requiring a guaranteed answer uses message_bot!
            const r = await callTool('message_bot', { botId: subId, text: 'REQUIRED_FOLLOWUP: run integration suite' })
            expect(r.isError).toBe(false)
            emit({ type: 'text', delta: 'Sent required follow-up.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('INTEGRATION_SUITE_PASSED')) {
            subFollowupDone = true
            emit({ type: 'text', delta: 'Follow-up complete.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        if (sessionId === subId) {
          if (message.includes('Initial audit')) {
            const r = await callTool('respond_to_message', { text: 'AUDIT_DRAFT_READY' })
            expect(r.isError).toBe(false)
            subFirstOutgoingId = String((r.details as { outgoingMessageId?: string })?.outgoingMessageId ?? '')
            emit({ type: 'text', delta: 'Sent draft.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('OPTIONAL_NOTE: thanks, also keep logs.')) {
            subOptionalReplyPrompt = message
            subOptionalReplySettled = true
            // Settle silently with plain text -> must NOT trigger any reminder!
            emit({ type: 'text', delta: 'Noted, keeping logs.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('REQUIRED_FOLLOWUP: run integration suite')) {
            // Forget respond_to_message -> must trigger reminder 1/2 because this is a message_bot request!
            emit({ type: 'text', delta: 'Ran suite locally without replying.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('Reminder (1/2)') && message.includes('respond_to_message')) {
            subFollowupReminderCount++
            const r = await callTool('respond_to_message', { text: 'INTEGRATION_SUITE_PASSED' })
            expect(r.isError).toBe(false)
            emit({ type: 'text', delta: 'Reported suite pass.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const parent = await manager.api.create({ name: 'Lead', about: '' })
    const sub = await manager.api.create({ name: 'Auditor', about: '', parentBotId: parent.id })
    parentId = parent.id
    subId = sub.id

    // Step 1: request -> reply -> parent optional respond_to_message (with quote) -> sub settles silently!
    await manager.api.prompt(parent.id, 'STEP_1_START')
    await waitFor(
      async () =>
        subOptionalReplySettled &&
        !(await manager.api.open(parent.id)).transcript.busy &&
        !(await manager.api.open(sub.id)).transcript.busy,
      Boolean,
    )
    await new Promise((r) => setTimeout(r, 50))

    // Sub received optional reply correlated to sub's own earlier outgoing message AND carrying the quote!
    expect(subFirstOutgoingId).toMatch(/^\d+$/)
    expect(subOptionalReplyPrompt).toContain('[Direct reply from bot "Lead"')
    expect(subOptionalReplyPrompt).toContain(`in reply to your message #${subFirstOutgoingId}`)
    expect(subOptionalReplyPrompt).toContain('AUDIT_DRAFT_READY')
    expect(fake.promptCalls.some((c) => c.message.includes('Reminder ('))).toBe(false)

    // Only 1 wait task exists on parent (the initial message_bot, now completed); ZERO wait tasks from either reply!
    const db = manager.getDb()!
    expect(db.listWaitTasksForOwner(parent.id)).toHaveLength(1)
    expect(db.listWaitTasksForOwner(parent.id)[0].status).toBe('completed')
    expect(db.listWaitTasksForOwner(sub.id)).toHaveLength(0)

    // Step 2: parent follow-up via message_bot creates a second wait task + required obligation!
    await manager.api.prompt(parent.id, 'STEP_2_FOLLOWUP_REQUEST')
    await waitFor(() => subFollowupDone, Boolean)
    expect(subFollowupReminderCount).toBe(1)
    const waitsAfterFollowup = db.listWaitTasksForOwner(parent.id)
    expect(waitsAfterFollowup).toHaveLength(2)
    expect(waitsAfterFollowup.every((w) => w.status === 'completed' && w.outcome === 'replied')).toBe(true)
    expect(db.listWaitTasksForOwner(sub.id)).toHaveLength(0)
  })

  it('handles queued & steered direct replies, durable inbox restart persistence, and legacy payloads without reply metadata', async () => {
    const dataDir = await makeTempDir('opengit-direct-reply-inbox-')
    let parentId = ''
    let subId = ''
    let releaseParentHold!: () => void
    const parentHoldGate = new Promise<void>((r) => {
      releaseParentHold = r
    })
    let parentHolding = false
    let steeredReplyHandled = false
    let queuedReplyHandled = false
    let parentSteerPersona = ''
    let parentQueuedPrompt = ''

    const fake1 = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === parentId) {
          if (message.includes('HOLD_PARENT_TURN')) {
            parentHolding = true
            await parentHoldGate
            steeredReplyHandled = true
            // Settle with plain text after steered direct reply -> ZERO reminders!
            emit({ type: 'text', delta: 'Finished held turn with steered reply.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('QUEUED_REPLY_BODY')) {
            queuedReplyHandled = true
            parentQueuedPrompt = message
            parentSteerPersona = message
            emit({ type: 'text', delta: 'Handled queued reply silently.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('KICK_SUB_1')) {
            await callTool('message_bot', { botId: subId, text: 'TASK_FOR_STEERED_REPLY' })
            emit({ type: 'text', delta: 'Sent task 1.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        if (sessionId === subId) {
          if (message.includes('TASK_FOR_STEERED_REPLY')) {
            // Wait until parent is holding so this reply queues on parent's inbox!
            await waitFor(() => parentHolding, Boolean)
            await callTool('respond_to_message', { text: 'STEERED_REPLY_BODY' })
            emit({ type: 'text', delta: 'Sent steered reply.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })

    const sharedDb1 = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb1.open()
    const queues1 = createQueuesService({ sharedDb: sharedDb1, recordDeadLetterErrors: false })
    const mgr1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dataDir,
      queues: queues1,
      emitEvent: () => undefined,
    })
    queues1.start()

    const parent = await mgr1.api.create({ name: 'Parent Q', about: '' })
    const sub = await mgr1.api.create({ name: 'Sub Q', about: '', parentBotId: parent.id })
    parentId = parent.id
    subId = sub.id

    // 1. Trigger sub-bot to reply while parent is busy on HOLD_PARENT_TURN so the reply queues on parent.
    await mgr1.api.prompt(parent.id, 'KICK_SUB_1')
    await waitFor(
      async () => !(await mgr1.api.open(parent.id)).transcript.busy,
      Boolean,
    )
    await mgr1.api.prompt(parent.id, 'HOLD_PARENT_TURN')
    await waitFor(
      async () => ((await mgr1.api.open(parent.id)).transcript.queued ?? []).some((q) => q.text === 'STEERED_REPLY_BODY'),
      Boolean,
    )

    // Also enqueue a second direct reply directly onto parent's durable inbox to test queued drain after steer!
    const queuedReplyItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId: parent.id,
      kind: 'bot',
      text: 'QUEUED_REPLY_BODY',
      origin: {
        kind: 'bot',
        botId: sub.id,
        botName: 'Sub Q',
        directKind: 'reply',
        replyTo: { messageId: '1', chainId: 'chain-q' },
      },
      chain: { chainId: 'chain-q', hops: 2, path: [parent.id, sub.id, parent.id] },
      createdAt: Date.now(),
    }
    queues1.push(BOT_INBOX_QUEUE_NAME, queuedReplyItem, { partitionKey: botInboxPartitionKey(parent.id) })

    // 2. Steer STEERED_REPLY_BODY onto parent!
    const queuedList = (await mgr1.api.open(parent.id)).transcript.queued ?? []
    const steerTarget = queuedList.find((q) => q.text === 'STEERED_REPLY_BODY')!
    await mgr1.api.steerQueued(parent.id, steerTarget.id)
    expect(fake1.steerCalls).toHaveLength(1)
    const steeredMsg = fake1.steerCalls[0].message
    const steeredIdMatch = /\[Direct reply from bot "Sub Q" \(id: [^,]+, message #(\d+), in reply to your message #\d+, hop 2\/5\): No acknowledgement required\.\]/.exec(
      steeredMsg,
    )
    expect(steeredIdMatch).not.toBeNull()
    const reservedSteerId = Number(steeredIdMatch![1])
    fake1.emittersBySession.get(parent.id)!({ type: 'steer_delivered' })
    expect(mgr1.getDb()!.readMessage(parent.id, reservedSteerId)?.text).toBe('STEERED_REPLY_BODY')
    expect(steeredMsg).toContain('<turn-instructions>')
    expect(steeredMsg).toContain('## Active turn: direct reply from a bot')

    // Release held turn -> settles silently with ZERO reminders, then drains QUEUED_REPLY_BODY silently too!
    releaseParentHold()
    await waitFor(
      async () =>
        steeredReplyHandled &&
        queuedReplyHandled &&
        !(await mgr1.api.open(parent.id)).transcript.busy,
      Boolean,
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(fake1.promptCalls.some((c) => c.message.includes('Reminder ('))).toBe(false)
    expect(parentQueuedPrompt).toContain('[Direct reply from bot "Sub Q"')
    expect(parentQueuedPrompt).toContain('in reply to your message #1')
    expect(parentSteerPersona).toContain('## Active turn: direct reply from a bot')

    // 3. Restart test: push BOTH a reply payload (directKind:'reply') and a legacy payload (NO directKind/replyTo) into durable bot.inbox before restart!
    mgr1.shutdown()
    queues1.push(
      BOT_INBOX_QUEUE_NAME,
      {
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: parent.id,
        kind: 'bot',
        text: 'RESTART_REPLY_PAYLOAD',
        origin: {
          kind: 'bot',
          botId: sub.id,
          botName: 'Sub Q',
          directKind: 'reply',
          replyTo: { messageId: '1', chainId: 'chain-restart' },
        },
        chain: { chainId: 'chain-restart', hops: 2, path: [parent.id, sub.id, parent.id] },
        createdAt: Date.now(),
      } satisfies BotInboxItem,
      { partitionKey: botInboxPartitionKey(parent.id) },
    )
    queues1.push(
      BOT_INBOX_QUEUE_NAME,
      {
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: parent.id,
        kind: 'bot',
        text: 'LEGACY_NO_METADATA_PAYLOAD',
        origin: { kind: 'bot', botId: sub.id, botName: 'Sub Q' },
        chain: { chainId: 'chain-legacy', hops: 1, path: [sub.id, parent.id] },
        createdAt: Date.now() + 1,
      } satisfies BotInboxItem,
      { partitionKey: botInboxPartitionKey(parent.id) },
    )
    queues1.shutdown()
    sharedDb1.close()

    const restartEvents: Array<{ msg: string; isContinuation: boolean }> = []
    const fake2 = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool, isContinuation }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === parentId) {
          restartEvents.push({ msg: message, isContinuation })
          if (message.includes('Reminder (1/2)') && message.includes('respond_to_message')) {
            await callTool('respond_to_message', { noResponse: true })
          }
          emit({ type: 'text', delta: 'Handled after restart.' })
          emit({ type: 'message_end' })
          return 'completed'
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })
    const sharedDb2 = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb2.open()
    const queues2 = createQueuesService({ sharedDb: sharedDb2, recordDeadLetterErrors: false })
    const mgr2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dataDir,
      queues: queues2,
      emitEvent: () => undefined,
    })
    closeables.push(() => {
      queues2.shutdown()
      mgr2.shutdown()
      sharedDb2.close()
    })
    queues2.start()

    await waitFor(
      () => restartEvents.some((e) => e.msg.includes('Reminder (1/2)')),
      Boolean,
      6_000,
    )
    await waitFor(
      async () => !(await mgr2.api.open(parent.id)).transcript.busy,
      Boolean,
    )

    // Durable reply payload settled silently in 1 step (no reminder)
    const restartReplyStep = restartEvents.find((e) => e.msg.includes('RESTART_REPLY_PAYLOAD'))
    expect(restartReplyStep).toBeDefined()
    expect(restartReplyStep?.msg).toContain('<turn-instructions>')
    expect(restartReplyStep?.msg).toContain('## Active turn: direct reply from a bot')
    expect(restartReplyStep?.msg).toContain('[Direct reply from bot "Sub Q"')

    // Legacy payload without directKind/replyTo retained required-obligation enforcement (triggered Reminder 1/2!)
    const legacyStep = restartEvents.find((e) => e.msg.includes('LEGACY_NO_METADATA_PAYLOAD'))
    expect(legacyStep).toBeDefined()
    expect(legacyStep?.msg).toContain('<turn-instructions>')
    expect(legacyStep?.msg).toContain('## Active turn: replying to a bot-origin message')
    expect(legacyStep?.msg).toContain('[Message from bot "Sub Q"')
    expect(restartEvents.filter((e) => e.isContinuation)).toHaveLength(1)
  })

  it('enforces hourly budget and hop caps on reply continuations while keeping noResponse: true exempt, and works end-to-end through real Pi SDK agent_before_settle', async () => {
    const dataDir = await makeTempDir('opengit-pi-reply-noloop-')
    const agentDir = path.join(dataDir, 'agent-runtime')
    let childId = ''
    let parentTurnCount = 0
    let childTurnCount = 0
    let parentSawDirectReply = false

    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += String(chunk)
      })
      req.on('end', () => {
        const body = JSON.parse(raw) as {
          messages?: Array<{ role?: string; content?: unknown }>
        }
        const msgs = body.messages ?? []
        const systemText = msgs
          .filter((m) => m.role === 'system')
          .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
          .join('\n')
        const lastMsg = msgs[msgs.length - 1]
        const allText = JSON.stringify(msgs)

        const sendSse = (payloads: unknown[]) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          for (const p of payloads) res.write(`data: ${JSON.stringify(p)}\n\n`)
          res.end('data: [DONE]\n\n')
        }
        const textSse = (text: string) =>
          sendSse([
            { id: 'c1', model: 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
            { id: 'c1', model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ])
        const toolSse = (id: string, name: string, args: Record<string, unknown>) =>
          sendSse([
            {
              id: 'c2',
              model: 'mock-model',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
                  },
                  finish_reason: null,
                },
              ],
            },
            { id: 'c2', model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ])

        if (systemText.includes('You are "Pi Reply Parent"')) {
          parentTurnCount++
          if (lastMsg?.role === 'tool') {
            textSse('Delegated to child.')
            return
          }
          if (allText.includes('PI_SUB_FINAL_ANSWER')) {
            parentSawDirectReply = true
            // Return plain assistant text ONLY — NO respond_to_message! Pi agent_before_settle must NOT inject a reminder!
            textSse('All done, reporting summary to user.')
            return
          }
          toolSse('tc-req-1', 'message_bot', { botId: childId, text: 'PI_RUN_TASK' })
          return
        }

        if (systemText.includes('You are "Pi Reply Child"')) {
          childTurnCount++
          if (lastMsg?.role === 'tool') {
            textSse('Child replied.')
            return
          }
          toolSse('tc-rep-1', 'respond_to_message', { text: 'PI_SUB_FINAL_ANSWER' })
          return
        }

        textSse('Fallback')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closeables.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    )
    const addr = server.address() as { port: number }
    const settings: AiSettings = {
      providers: [
        {
          id: 'mock-pi',
          name: 'Mock Pi',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          apiKey: 'test-key',
          models: [{ id: 'mock-model', name: 'Mock Model', images: false }],
        },
      ],
      defaultModel: { provider: 'mock-pi', id: 'mock-model' },
      chatModel: null,
    }

    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: settings })
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: settings,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const parent = await manager.api.create({ name: 'Pi Reply Parent', about: '' })
    const child = await manager.api.create({ name: 'Pi Reply Child', about: '', parentBotId: parent.id })
    childId = child.id

    await manager.api.prompt(parent.id, 'Run task on child')
    await waitFor(
      async () =>
        parentSawDirectReply &&
        !(await manager.api.open(parent.id)).transcript.busy &&
        !(await manager.api.open(child.id)).transcript.busy,
      Boolean,
      10_000,
    )
    await new Promise((r) => setTimeout(r, 80))

    // Parent: request call (1) + post-tool text (2) + reply turn plain text settle (3) — zero reminders!
    expect(parentTurnCount).toBe(3)
    // Child: reply call (1) + post-tool text (2) — never woken a second time!
    expect(childTurnCount).toBe(2)
    const db = manager.getDb()!
    expect(db.listWaitTasksForOwner(parent.id)).toHaveLength(1)
    expect(db.listWaitTasksForOwner(parent.id)[0]).toMatchObject({ status: 'completed', outcome: 'replied' })
    expect(db.listWaitTasksForOwner(child.id)).toHaveLength(0)
  }, 15_000)

  it('enforces call/budget caps on reply-to-reply loops while keeping noResponse: true exempt on optional reply turns', async () => {
    const dataDir = await makeTempDir('opengit-reply-budget-cap-')
    let parentId = ''
    let subId = ''
    let budgetBlockedReason = ''
    let noResponseSucceededOnReply = false

    const fake = createFakeBotBackend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }): Promise<AgentBeforeSettleOutcome> => {
        if (sessionId === parentId) {
          if (message.includes('START_BUDGET_TEST')) {
            await callTool('message_bot', { botId: subId, text: 'PING_1' })
            emit({ type: 'text', delta: 'Sent PING_1.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
          if (message.includes('PONG_1')) {
            // Parent has only maxCallsPerHour: 1 -> attempting to send a reply must be blocked by call budget!
            const blocked = await callTool('respond_to_message', { text: 'EXTRA_REPLY_OVER_BUDGET' })
            expect(blocked.isError).toBe(true)
            budgetBlockedReason = blocked.text
            // Even at zero budget on an optional reply turn, noResponse: true stays accepted and closes cleanly!
            const closed = await callTool('respond_to_message', { noResponse: true })
            expect(closed.isError).toBe(false)
            noResponseSucceededOnReply = true
            emit({ type: 'text', delta: 'Closed cleanly after budget limit.' })
            emit({ type: 'message_end' })
            return 'completed'
          }
        }
        if (sessionId === subId && message.includes('PING_1')) {
          await callTool('respond_to_message', { text: 'PONG_1' })
          emit({ type: 'text', delta: 'Sent PONG_1.' })
          emit({ type: 'message_end' })
          return 'completed'
        }
        emit({ type: 'text', delta: 'OK' })
        emit({ type: 'message_end' })
        return 'completed'
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      communicationGuard: { maxHops: 5, maxCallsPerHour: 1, maxTokensPerHour: 50_000 },
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const parent = await manager.api.create({ name: 'Budget Parent', about: '' })
    const sub = await manager.api.create({ name: 'Budget Sub', about: '', parentBotId: parent.id })
    parentId = parent.id
    subId = sub.id

    await manager.api.prompt(parent.id, 'START_BUDGET_TEST')
    await waitFor(() => noResponseSucceededOnReply, Boolean)
    expect(budgetBlockedReason).toMatch(/budget|Finish this turn normally/i)
    expect(manager.getDb()!.listWaitTasksForOwner(sub.id)).toHaveLength(0)
  })
})
