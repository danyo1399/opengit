/**
 * Comprehensive unit & integration tests for Issue #215:
 * Channel replies, multi-mention delivery, mandatory per-recipient responses,
 * lifecycle-only `bot.turn.settled` with coalesced owner wakes, per-recipient
 * `channel_wait` tracking (v30 -> v31 migration), full `read_channel` projection,
 * cursor-neutral `get_channel_event` / FTS5 `search_channel`, and Pi/CLI MCP parity.
 */
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentChatEvent, AgentModelInfo } from '../src/shared/agentChat'
import {
  formatTeamEventForReadTool,
  formatTeamEventSummary,
  resolveTeamMessageMentions,
  validateTeamPostArgs,
  validateRespondToTeamArgs,
} from '../src/shared/botTeams'
import { sanitizeBotTeamEventForWeb } from '../src/shared/remoteWeb'
import type {
  AgentBeforeSettleOutcome,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { BotCommunicationGuard } from '../src/main/botCommunication'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createBotsApi } from '../src/main/bots'
import {
  BOTS_MIGRATIONS,
  BOTS_SCHEMA_VERSION,
  openBotsDb,
  verifyBotsFtsIntegrity,
} from '../src/main/botsDb'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { migrateDatabase } from '../src/main/db/migrator'
import { createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-ch-v2-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeables.length > 0) {
    const fn = closeables.pop()!
    await fn()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-test',
  name: 'GPT Test',
  reasoning: false,
  images: true,
}

type FakeToolResult = { text: string; details?: unknown; isError?: boolean }

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last!: T
  while (Date.now() < deadline) {
    last = await fn()
    if (predicate(last)) return last
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`waitFor timed out (last=${JSON.stringify(last)})`)
}

function createFakeChannelV2Backend(options: {
  enforceBeforeSettle?: boolean
  noModelForSession?: (sessionId: string) => boolean
  onPrompt?: (ctx: {
    sessionId: string
    message: string
    stepIndex: number
    isContinuation: boolean
    emit: (event: AgentChatEvent) => void
    callTool: (name: string, args: unknown) => Promise<FakeToolResult>
  }) => Promise<AgentBeforeSettleOutcome | void> | AgentBeforeSettleOutcome | void
}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const promptCalls: Array<{ sessionId: string; message: string; isContinuation: boolean }> = []
  const emitters = new Map<string, (event: AgentChatEvent) => void>()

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
      return { text: '', model: TEST_MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: TEST_MODEL }
    },
    async syncSettings() {},
    shutdown() {},
    async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      createdSessions.push(sessionOpts)
      const sid = sessionOpts.sessionId ?? 'unknown'
      const listeners = new Set<(event: AgentChatEvent) => void>()
      const emit = (event: AgentChatEvent) => {
        for (const fn of listeners) fn(event)
      }
      emitters.set(sid, emit)
      const hasModel = !(options.noModelForSession?.(sid) ?? false)
      let streaming = false
      let disposed = false
      let aborted = false
      let toolCounter = 0

      const callTool = async (name: string, args: unknown): Promise<FakeToolResult> => {
        const toolCallId = `tc-${sid}-${++toolCounter}`
        emit({ type: 'tool_start', id: toolCallId, name, summary: name })
        if (sessionOpts.beforeToolCall) {
          const decision = await sessionOpts.beforeToolCall({
            toolCallId,
            toolName: name,
            input: args,
          })
          if (decision?.block) {
            emit({ type: 'tool_end', id: toolCallId, isError: true, output: decision.reason })
            return { text: decision.reason, isError: true, details: { blocked: true, reason: decision.reason } }
          }
        }
        const tool = sessionOpts.customTools?.find((t) => t.name === name)
        if (!tool) {
          const text = `Tool "${name}" not found.`
          emit({ type: 'tool_end', id: toolCallId, isError: true, output: text })
          return { text, isError: true }
        }
        const res = await tool.execute((args ?? {}) as Record<string, unknown>, undefined, toolCallId)
        emit({ type: 'tool_end', id: toolCallId, isError: Boolean(res.isError), output: res.text })
        return { ...res, isError: Boolean(res.isError) }
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return hasModel ? TEST_MODEL : null
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionOpts.sessionFile
        },
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        async prompt(message) {
          if (disposed) return
          streaming = true
          aborted = false
          try {
            let nextMessage = message
            let stepIndex = 0
            while (stepIndex < 6) {
              const isContinuation = stepIndex > 0
              promptCalls.push({ sessionId: sid, message: nextMessage, isContinuation })
              const outcome =
                (await options.onPrompt?.({
                  sessionId: sid,
                  message: nextMessage,
                  stepIndex,
                  isContinuation,
                  emit,
                  callTool,
                })) ?? (aborted ? 'aborted' : 'completed')

              if (!options.enforceBeforeSettle || !sessionOpts.beforeSettle) {
                emit({ type: 'settled', aborted: outcome === 'aborted' })
                break
              }

              const decision = await sessionOpts.beforeSettle({ outcome })
              if (outcome === 'completed' && decision?.continueMessage?.trim()) {
                nextMessage = decision.continueMessage
                stepIndex++
                continue
              }
              emit({ type: 'settled', aborted: outcome === 'aborted' })
              break
            }
          } finally {
            streaming = false
          }
        },
        async steer(message) {
          promptCalls.push({ sessionId: sid, message, isContinuation: false })
        },
        async abort() {
          aborted = true
          if (streaming) {
            streaming = false
            emit({ type: 'settled', aborted: true })
          }
        },
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        setReadOnly() {},
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async compact() {
          return { summary: 'compacted', tokensBefore: 100, compactedAt: Date.now() }
        },
        dispose() {
          disposed = true
          listeners.clear()
        },
      }
      return handle
    },
  }
  return { backend, createdSessions, promptCalls, emitters }
}

describe('1. Mention parsing, validation, scope-first security, and removed recipient params', () => {
  const allBots = [
    { id: 'lead-1', name: 'Lead', parentBotId: null },
    { id: 'qa-bot', name: 'QA', parentBotId: 'lead-1' },
    { id: 'qa-helper', name: 'QA Helper', parentBotId: 'lead-1' },
    { id: 'docs-1', name: 'Docs Worker', parentBotId: 'lead-1' },
    { id: 'dup-1', name: 'Helper', parentBotId: 'lead-1' },
    { id: 'dup-2', name: 'Helper', parentBotId: 'lead-1' },
    { id: 'peer-root', name: 'Support Peer', parentBotId: null },
    { id: 'foreign-sub', name: 'Secret Sub', parentBotId: 'peer-root' },
  ]

  it('rejects removed botId, mention, and recipientBotId params on post_team_message and replyToSeq/recipient params on respond_to_team_message', () => {
    for (const removed of [{ botId: 'qa-bot' }, { mention: '@QA' }, { recipientBotId: 'qa-bot' }]) {
      const res = validateTeamPostArgs({ ...removed, text: 'Hello' })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe('invalid_args')
        expect(res.reason).toContain('replyToSeq')
        expect(res.reason).toContain('@<slug>')
      }
    }

    for (const disallowed of [
      { replyToSeq: 4 },
      { botId: 'qa-bot' },
      { mention: '@QA' },
      { recipientBotId: 'qa-bot' },
    ]) {
      const res = validateRespondToTeamArgs({ ...disallowed, text: 'Reply' })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe('invalid_args')
        expect(res.reason).toContain('post_team_message')
      }
    }

    expect(validateRespondToTeamArgs({ noResponse: true, text: 'conflict' }).ok).toBe(false)
    expect(validateRespondToTeamArgs({}).ok).toBe(false)
    expect(validateRespondToTeamArgs({ noResponse: true }).ok).toBe(true)
    expect(validateTeamPostArgs({ text: 'Announcement with no mentions' }).ok).toBe(true)
  })

  it('extracts 0, 1, and N deduplicated body mentions preserving first-appearance order, precedence, code/email/hyphen exclusions, and scope-first security', () => {
    // 0 mentions (ignoring inline code, fenced code, emails, and double-@@)
    const zero = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: [
        'Status update for user@example.com and @@literal.',
        'Code reference `@unknown-in-code` and:',
        '```ts',
        '@qa-bot @nobody',
        '```',
      ].join('\n'),
      allBots,
    })
    expect(zero).toEqual({ ok: true, teamId: 'lead-1', mentions: [], targets: [], mentionAll: false })

    // Multiple mentions deduplicated by canonical ID preserving first-appearance order,
    // including hyphen non-boundary (@qa-helper != @qa) and case-insensitive slugs (@QA-Helper, @Docs-Worker).
    const multi = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Sync @qa-helper, @docs-worker, @qa, @DOCS-WORKER, and @QA-Helper please.',
      allBots,
    })
    expect(multi.ok).toBe(true)
    if (multi.ok) {
      expect(multi.mentions.map((m) => m.botId)).toEqual(['qa-helper', 'docs-1', 'qa-bot'])
    }

    // Quoted display names and canonical IDs (when id !== slug) are rejected atomically with @<slug> hints.
    const quotedRejected = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Sync @"Docs Worker" and @docs-1 please.',
      allBots,
    })
    expect(quotedRejected.ok).toBe(false)
    if (!quotedRejected.ok) {
      expect(quotedRejected.code).toBe('invalid_args')
      expect(quotedRejected.reason).toContain('@docs-worker')
    }

    // Self-mention rejected
    const selfRes = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Note to @lead-1 and @qa',
      allBots,
    })
    expect(selfRes).toMatchObject({ ok: false, code: 'self_message' })

    // Legacy duplicate slug fails atomically with rename guidance (never suggesting canonical @<id>!).
    const ambigRes = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Please check @Helper',
      allBots,
    })
    expect(ambigRes.ok).toBe(false)
    if (!ambigRes.ok) {
      expect(ambigRes.code).toBe('ambiguous_mention')
      expect(ambigRes.candidates).toEqual([
        { botId: 'dup-1', name: 'Helper' },
        { botId: 'dup-2', name: 'Helper' },
      ])
      expect(ambigRes.reason).toContain('Rename')
      expect(ambigRes.reason).not.toContain('@dup-1')
    }

    // Unknown token includes backtick escaping hint
    const unknownRes = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Ping @ghost-token',
      allBots,
    })
    expect(unknownRes.ok).toBe(false)
    if (!unknownRes.ok) {
      expect(unknownRes.code).toBe('unknown_mention')
      expect(unknownRes.reason).toContain('`@ghost-token`')
    }

    // Scope-first security: leader mentioning visible top-level peer -> access_denied + Use message_bot hint
    const peerHint = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Ask @support-peer about this',
      allBots,
    })
    expect(peerHint.ok).toBe(false)
    if (!peerHint.ok) {
      expect(peerHint.code).toBe('access_denied')
      expect(peerHint.reason).toContain('message_bot')
    }

    // Scope-first security: foreign sub-bot -> generic unknown_mention with ZERO leakage of name/ID
    const foreignLeak = resolveTeamMessageMentions({
      senderBotId: 'lead-1',
      text: 'Ask @foreign-sub about this',
      allBots,
    })
    expect(foreignLeak.ok).toBe(false)
    if (!foreignLeak.ok) {
      expect(foreignLeak.code).toBe('unknown_mention')
      expect(foreignLeak.reason).not.toContain('Secret Sub')
    }
  })
})

describe('2 & 3. Zero-recipient posts, channel replies (replyToSeq), deduplicated fan-out, and self/deleted reply targets', () => {
  it('supports zero-recipient posts with metadata-only attachments, channel replies waking author + body mentions deduplicated, and self/deleted reply targets', async () => {
    const dir = await makeTempDir()
    const toolResults: Record<string, FakeToolResult> = {}
    const wokenByBot = new Map<string, string[]>()
    let ownerId = ''
    let workerAId = ''
    let workerBId = ''
    let workerCId = ''
    let firstSeq = 0
    let replySeq = 0

    const fake = createFakeChannelV2Backend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        const list = wokenByBot.get(sessionId) ?? []
        list.push(message)
        wokenByBot.set(sessionId, list)

        if (sessionId === ownerId && message.includes('POST_ZERO_WITH_ATTACHMENT')) {
          const samplePath = path.join(dir, 'release-notes.txt')
          await fs.writeFile(samplePath, 'Release notes v2', 'utf8')
          toolResults.zeroPost = await callTool('post_team_message', {
            text: 'FYI: release window opens at 17:00 UTC.',
            attachments: [{ path: samplePath }],
          })
          firstSeq = Number((toolResults.zeroPost.details as { teamSeq?: number })?.teamSeq ?? 0)
        } else if (sessionId === ownerId && message.includes('TEST_INVALID_REPLIES')) {
          // Missing seq
          toolResults.missingReply = await callTool('post_team_message', {
            text: 'Replying to missing',
            replyToSeq: 9999,
          })
          // Non-message.posted event (#1 is team.created)
          toolResults.nonMessageReply = await callTool('post_team_message', {
            text: 'Replying to lifecycle event',
            replyToSeq: 1,
          })
          // Self-reply with no mentions -> allowed, preserves replyToSeq, wakes 0 bots!
          toolResults.selfReply = await callTool('post_team_message', {
            text: 'Adding follow-up note to my own announcement.',
            replyToSeq: firstSeq,
          })
        } else if (sessionId === workerAId && message.includes('WORKER_A_REPLY_AND_MENTION')) {
          // Worker A replies to Owner's post (#firstSeq) AND mentions @lead (overlap -> deduped!) + @worker-b
          toolResults.replyOverlap = await callTool('post_team_message', {
            text: 'Reviewing this with @lead and @worker-b.',
            replyToSeq: firstSeq,
          })
          replySeq = Number((toolResults.replyOverlap.details as { teamSeq?: number })?.teamSeq ?? 0)
        } else if (sessionId === ownerId && message.includes('Reviewing this with')) {
          toolResults.ownerRespond = await callTool('respond_to_team_message', { noResponse: true })
        } else if (sessionId === workerBId && message.includes('Reviewing this with')) {
          toolResults.workerBRespond = await callTool('respond_to_team_message', { noResponse: true })
        } else if (sessionId === ownerId && message.includes('REPLY_TO_DELETED_AUTHOR')) {
          // Worker A was deleted; replying to Worker A's event still works and wakes 0 bots (or only explicit mentions)!
          toolResults.deletedAuthorReply = await callTool('post_team_message', {
            text: 'Closing thread after Worker A left.',
            replyToSeq: replySeq,
          })
        }
        emit({ type: 'text', delta: `ok ${sessionId}` })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dir, emitEvent: () => undefined })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Lead', about: '' })
    const workerA = await mgr.api.create({ name: 'Worker A', about: '', parentBotId: owner.id })
    const workerB = await mgr.api.create({ name: 'Worker B', about: '', parentBotId: owner.id })
    const workerC = await mgr.api.create({ name: 'Worker C', about: '', parentBotId: owner.id })
    ownerId = owner.id
    workerAId = workerA.id
    workerBId = workerB.id
    workerCId = workerC.id

    // 1. Zero-recipient post with attachment -> succeeds, 0 wakes, 0 team_wait tasks, metadata-only attachment, no recipient copies
    await mgr.api.prompt(owner.id, 'POST_ZERO_WITH_ATTACHMENT')
    await waitFor(() => Boolean(toolResults.zeroPost), Boolean)
    expect(toolResults.zeroPost.isError).toBe(false)
    expect(firstSeq).toBeGreaterThan(0)
    const db = mgr.getDb()!
    const zeroEvent = db.getTeamEvent(owner.id, firstSeq)!
    expect(zeroEvent.type).toBe('message.posted')
    if (zeroEvent.type === 'message.posted') {
      expect(zeroEvent.payload.mentions).toEqual([])
      expect(zeroEvent.payload.recipientBotId).toBeUndefined()
      expect(zeroEvent.payload.attachments).toEqual([{ name: 'release-notes.txt', kind: 'text' }])
    }
    expect(db.listWaitTasksForOwner(owner.id)).toHaveLength(0)
    expect(wokenByBot.get(workerAId)).toBeUndefined()
    expect(wokenByBot.get(workerBId)).toBeUndefined()
    expect(db.listAttachments(workerAId)).toHaveLength(0)

    // 2. Invalid reply targets fail atomically; self-reply succeeds with 0 wakes & preserved reply context
    const seqBeforeInvalid = db.getTeamLatestSeq(owner.id)
    await mgr.api.prompt(owner.id, 'TEST_INVALID_REPLIES')
    await waitFor(() => Boolean(toolResults.selfReply), Boolean)
    expect(toolResults.missingReply.isError).toBe(true)
    expect(toolResults.nonMessageReply.isError).toBe(true)
    expect(toolResults.selfReply.isError).toBe(false)
    const selfReplySeq = Number((toolResults.selfReply.details as { teamSeq?: number })?.teamSeq ?? 0)
    expect(selfReplySeq).toBe(seqBeforeInvalid + 1)
    const selfReplyEv = db.getTeamEvent(owner.id, selfReplySeq)!
    expect(selfReplyEv.type === 'message.posted' && selfReplyEv.payload.replyToSeq).toBe(firstSeq)
    expect(selfReplyEv.type === 'message.posted' && selfReplyEv.payload.replyToAuthorBotId).toBe(ownerId)
    expect(selfReplyEv.type === 'message.posted' && selfReplyEv.payload.replyToPreview).toContain('17:00 UTC')
    expect(db.listWaitTasksForOwner(owner.id)).toHaveLength(0)

    // 3. Reply waking author (Lead) + overlapping body @Lead + @Worker B -> deduplicated: Lead woken ONCE, Worker B woken ONCE, 2 independent team_wait tasks!
    await mgr.api.prompt(workerA.id, 'WORKER_A_REPLY_AND_MENTION')
    await waitFor(() => Boolean(toolResults.ownerRespond && toolResults.workerBRespond), Boolean)
    expect(toolResults.replyOverlap.isError).toBe(false)
    const overlapDetails = toolResults.replyOverlap.details as {
      recipientCount: number
      deliveries: Array<{ targetBotId: string }>
    }
    expect(overlapDetails.recipientCount).toBe(2)
    expect(overlapDetails.deliveries.map((d) => d.targetBotId)).toEqual([ownerId, workerBId])
    const workerAWaits = db.listWaitTasksByTeamEvent(owner.id, replySeq)
    expect(workerAWaits).toHaveLength(2)
    expect(workerAWaits.map((w) => w.targetBotId).sort()).toEqual([ownerId, workerBId].sort())
    expect(workerAWaits.every((w) => w.status === 'completed' && w.outcome === 'no_response')).toBe(true)
    expect(wokenByBot.get(workerCId)).toBeUndefined()

    // 4. Reply to deleted author preserves snapshot context and skips waking deleted author
    await mgr.api.delete(workerA.id)
    await mgr.api.prompt(owner.id, 'REPLY_TO_DELETED_AUTHOR')
    await waitFor(() => Boolean(toolResults.deletedAuthorReply), Boolean)
    expect(toolResults.deletedAuthorReply.isError).toBe(false)
    const delDetails = toolResults.deletedAuthorReply.details as { teamSeq: number; recipientCount: number }
    expect(delDetails.recipientCount).toBe(0)
    const delEv = db.getTeamEvent(owner.id, delDetails.teamSeq)!
    expect(delEv.type === 'message.posted' && delEv.payload.replyToSeq).toBe(replySeq)
    expect(delEv.type === 'message.posted' && delEv.payload.replyToAuthorBotId).toBe(workerAId)
    expect(delEv.type === 'message.posted' && delEv.payload.replyToAuthorNameAtSend).toBe('Worker A')
  })
})

describe('4 & 10. Atomic pre-post failure, attachment rollback, fan-out cap, and multi-recipient communication guards', () => {
  it('enforces fan-out cap, A->B->A->B continuation, multi-bot ring blocking, and atomic N-recipient debits on BotCommunicationGuard', () => {
    const guard = new BotCommunicationGuard({
      maxHops: 5,
      maxCallsPerHour: 3,
      maxTokensPerHour: 500,
      maxTeamFanout: 2,
    })

    // Fan-out > maxChannelFanout rejected with zero debit
    const overFanout = guard.checkAndRecordBatchCall({
      senderBotId: 'a',
      targetBotIds: ['b', 'c', 'd'],
      estimatedTokensPerTarget: 50,
      allowDirectContinuation: true,
    })
    expect(overFanout).toMatchObject({ allowed: false, code: 'fanout_cap' })
    expect(guard.getUsage('a')).toMatchObject({ callsUsed: 0, tokensUsed: 0 })

    // Aggregate call budget: 2 recipients succeeds (debits 2 calls, 200 tokens), next 2-recipient post refused atomically (needs 2, only 1 left)
    const okBatch = guard.checkAndRecordBatchCall({
      senderBotId: 'a',
      targetBotIds: ['b', 'c'],
      estimatedTokensPerTarget: 100,
      allowDirectContinuation: true,
    })
    expect(okBatch.allowed).toBe(true)
    expect(guard.getUsage('a')).toMatchObject({ callsUsed: 2, tokensUsed: 200 })

    const overBudget = guard.checkAndRecordBatchCall({
      senderBotId: 'a',
      targetBotIds: ['b', 'c'],
      estimatedTokensPerTarget: 100,
      allowDirectContinuation: true,
    })
    expect(overBudget).toMatchObject({ allowed: false, code: 'call_budget_exceeded' })
    expect(guard.getUsage('a')).toMatchObject({ callsUsed: 2, tokensUsed: 200 })

    // Direct two-bot back-and-forth A -> B -> A -> B allowed up to maxHops, while ring A -> B -> C -> A -> B is blocked!
    const chainGuard = new BotCommunicationGuard({ maxHops: 5, maxCallsPerHour: 50, maxTokensPerHour: 50_000 })
    const h1 = chainGuard.evaluateBatch({ senderBotId: 'a', targetBotIds: ['b'], allowDirectContinuation: true })
    expect(h1.allowed).toBe(true)
    const c1 = h1.allowed ? h1.nextChainsByTarget.get('b')! : null
    const h2 = chainGuard.evaluateBatch({ senderBotId: 'b', targetBotIds: ['a'], activeChain: c1, allowDirectContinuation: true })
    expect(h2.allowed).toBe(true)
    const c2 = h2.allowed ? h2.nextChainsByTarget.get('a')! : null
    const h3 = chainGuard.evaluateBatch({ senderBotId: 'a', targetBotIds: ['b'], activeChain: c2, allowDirectContinuation: true })
    expect(h3.allowed).toBe(true)

    // Multi-bot ring A -> B -> C -> A -> B blocked!
    const ringChain = { chainId: 'ring-1', hops: 3, path: ['a', 'b', 'c', 'a'] }
    const ringBlocked = chainGuard.evaluateBatch({
      senderBotId: 'a',
      targetBotIds: ['b'],
      activeChain: ringChain,
      allowDirectContinuation: true,
    })
    expect(ringBlocked).toMatchObject({ allowed: false, code: 'cycle_detected' })
  })

  it('aborts atomically with zero channel events, zero inbox items, zero attachment copies, and zero wait tasks when any recipient lacks a model', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let goodSubId = ''
    let brokenSubId = ''
    let postResult: FakeToolResult | null = null

    const fake = createFakeChannelV2Backend({
      noModelForSession: (sid) => sid === brokenSubId,
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('FANOUT_ONE_BROKEN')) {
          const attPath = path.join(dir, 'plan.txt')
          await fs.writeFile(attPath, 'Plan content', 'utf8')
          postResult = await callTool('post_team_message', {
            text: '@good-sub @broken-sub review plan',
            attachments: [{ path: attPath }],
          })
        }
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dir, emitEvent: () => undefined })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const goodSub = await mgr.api.create({ name: 'Good Sub', about: '', parentBotId: owner.id })
    const brokenSub = await mgr.api.create({ name: 'Broken Sub', about: '', parentBotId: owner.id })
    ownerId = owner.id
    goodSubId = goodSub.id
    brokenSubId = brokenSub.id

    const db = mgr.getDb()!
    const seqBefore = db.getTeamLatestSeq(owner.id)

    await mgr.api.prompt(owner.id, 'FANOUT_ONE_BROKEN')
    await waitFor(() => Boolean(postResult), Boolean)

    expect(postResult!.isError).toBe(true)
    expect(postResult!.details).toMatchObject({ delivered: false, code: 'no_model' })
    // Zero side effects!
    expect(db.getTeamLatestSeq(owner.id)).toBe(seqBefore)
    expect(db.listAttachments(goodSubId)).toHaveLength(0)
    expect(db.listAttachments(brokenSubId)).toHaveLength(0)
    expect(db.listWaitTasksForOwner(owner.id)).toHaveLength(0)
  })

  it('rolls back earlier recipients attachment copies if a later recipient fails attachment preparation mid-fan-out', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let sub1Id = ''
    let sub2Id = ''
    let postResult: FakeToolResult | null = null

    const fake = createFakeChannelV2Backend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('MID_FANOUT_FAIL')) {
          const attPath = path.join(dir, 'diagram.txt')
          await fs.writeFile(attPath, 'Architecture diagram notes', 'utf8')
          postResult = await callTool('post_team_message', {
            text: '@first-sub @second-sub inspect attached diagram',
            attachments: [{ path: attPath }],
          })
        }
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dir, emitEvent: () => undefined })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const sub1 = await mgr.api.create({ name: 'First Sub', about: '', parentBotId: owner.id })
    const sub2 = await mgr.api.create({ name: 'Second Sub', about: '', parentBotId: owner.id })
    ownerId = owner.id
    sub1Id = sub1.id
    sub2Id = sub2.id

    // Force recipient #2's attachment storage directory to fail creation (replace `attachments` with a regular file)
    // while recipient #1 succeeds normally.
    const sub2AttachmentsBlocker = path.join(sub2.homeDir, 'attachments')
    await fs.rm(sub2AttachmentsBlocker, { recursive: true, force: true })
    await fs.writeFile(sub2AttachmentsBlocker, 'blocker', 'utf8')

    const db = mgr.getDb()!
    const seqBefore = db.getTeamLatestSeq(owner.id)

    await mgr.api.prompt(owner.id, 'MID_FANOUT_FAIL')
    await waitFor(() => Boolean(postResult), Boolean)

    expect(postResult!.isError).toBe(true)
    expect(db.getTeamLatestSeq(owner.id)).toBe(seqBefore)
    // Recipient #1's newly created attachment row AND disk files MUST already be rolled back synchronously before dispatchChannelPost returns!
    expect(db.listAttachments(sub1Id)).toHaveLength(0)
    expect(db.listAttachments(sub2Id)).toHaveLength(0)
    const sub1AttDir = path.join(sub1.homeDir, 'attachments')
    if (existsSync(sub1AttDir)) {
      const entries = await fs.readdir(sub1AttDir)
      expect(entries.filter((e) => e !== 'thumbnails')).toHaveLength(0)
    }
    expect(db.listWaitTasksForOwner(owner.id)).toHaveLength(0)
  })

  it('awaits full attachment rollback on disk before returning when aggregate communication guard refuses after attachment preparation', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let sub1Id = ''
    let sub2Id = ''
    let guardBlockedResult: FakeToolResult | null = null
    let diskEntriesImmediatelyAfterFailure: string[] = []

    const fake = createFakeChannelV2Backend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('POST_OVER_TOKEN_BUDGET')) {
          const attPath = path.join(dir, 'large-notes.txt')
          await fs.writeFile(attPath, 'Detailed release notes '.repeat(80), 'utf8')
          guardBlockedResult = await callTool('post_team_message', {
            text: '@alpha-sub @beta-sub review large notes',
            attachments: [{ path: attPath }],
          })
          // Inspect disk IMMEDIATELY on return (no tick/wait) to prove rollback was awaited!
          const sub1AttDir = path.join(dir, 'bots', sub1Id, 'attachments')
          if (existsSync(sub1AttDir)) {
            diskEntriesImmediatelyAfterFailure = (await fs.readdir(sub1AttDir)).filter((e) => e !== 'thumbnails')
          }
        }
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
      },
    })

    // Small token budget: pre-check passes for short message text (~10 tokens/target = 20),
    // but after attachment preparation includes manifest + extracted text, final aggregate tokens exceed 80!
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      communicationGuard: { maxHops: 5, maxCallsPerHour: 20, maxTokensPerHour: 80 },
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const sub1 = await mgr.api.create({ name: 'Alpha Sub', about: '', parentBotId: owner.id })
    const sub2 = await mgr.api.create({ name: 'Beta Sub', about: '', parentBotId: owner.id })
    ownerId = owner.id
    sub1Id = sub1.id
    sub2Id = sub2.id

    const db = mgr.getDb()!
    const seqBefore = db.getTeamLatestSeq(owner.id)

    await mgr.api.prompt(owner.id, 'POST_OVER_TOKEN_BUDGET')
    await waitFor(() => Boolean(guardBlockedResult), Boolean)

    expect(guardBlockedResult!.isError).toBe(true)
    expect(guardBlockedResult!.details).toMatchObject({ delivered: false, code: 'token_budget_exceeded' })
    expect(diskEntriesImmediatelyAfterFailure).toEqual([])
    expect(db.listAttachments(sub1Id)).toHaveLength(0)
    expect(db.listAttachments(sub2Id)).toHaveLength(0)
    expect(db.getTeamLatestSeq(owner.id)).toBe(seqBefore)
    expect(db.listWaitTasksForOwner(owner.id)).toHaveLength(0)
  })
})

describe('5, 6, 7. respond_to_channel_message obligations, reminders, per-recipient waits, lifecycle-only settle, and coalesced owner wakes', () => {
  it('enforces bounded beforeSettle reminders until respond_to_channel_message, ignores plain text and post_channel_message, skips duplicate owner wake when owner was already woken, and fails unsettled channel_wait as no_reply', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let subAId = ''
    let subBId = ''
    const subAPrompts: string[] = []
    const subBPrompts: string[] = []
    const ownerSystemWakes: string[] = []
    let ownerRepliedToSubA = false
    let postSeq = 0

    const fake = createFakeChannelV2Backend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, stepIndex, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('START_FANOUT')) {
          const res = await callTool('post_team_message', {
            text: '@sub-a @sub-b please confirm readiness',
          })
          expect(res.isError).toBe(false)
          postSeq = Number((res.details as { teamSeq?: number })?.teamSeq ?? 0)
        } else if (sessionId === subAId) {
          subAPrompts.push(message)
          if (stepIndex === 0) {
            // Plain text + post_team_message do NOT satisfy the obligation -> must trigger reminder 1!
            await callTool('post_team_message', { text: 'Side note with no mentions' })
            emit({ type: 'text', delta: 'PRIVATE_SUB_A_TEXT_DO_NOT_LEAK' })
            emit({ type: 'message_end' })
            return
          }
          // Step 1 (after reminder 1): call respond_to_team_message with text -> auto-replies to #postSeq, waking Leader!
          const resp = await callTool('respond_to_team_message', {
            text: 'SUB_A_OFFICIAL_TEAM_REPLY: all checks green.',
          })
          expect(resp.isError).toBe(false)
          // Calling respond_to_team_message a second time fails with already_responded
          const dup = await callTool('respond_to_team_message', { noResponse: true })
          expect(dup.isError).toBe(true)
          expect(dup.details).toMatchObject({ responded: false, code: 'already_responded' })
          emit({ type: 'text', delta: 'PRIVATE_SUB_A_AFTER_REPLY_DO_NOT_LEAK' })
          emit({ type: 'message_end' })
          return
        } else if (sessionId === subBId) {
          subBPrompts.push(message)
          // Sub B NEVER calls respond_to_team_message -> gets 2 reminders, settles fail-safe, wait fails with no_reply!
          emit({ type: 'text', delta: 'PRIVATE_SUB_B_UNRESPONDED_TEXT' })
          emit({ type: 'message_end' })
          return
        } else if (sessionId === ownerId && message.includes('SUB_A_OFFICIAL_TEAM_REPLY')) {
          ownerRepliedToSubA = true
          // Leader closes its obligation on Sub A's reply with noResponse: true
          const close = await callTool('respond_to_team_message', { noResponse: true })
          expect(close.isError).toBe(false)
        } else if (sessionId === ownerId && message.includes('System message (Team')) {
          ownerSystemWakes.push(message)
          // Informational team-settle wake carries NO respond_to_team_message obligation!
          const errCall = await callTool('respond_to_team_message', { noResponse: true })
          expect(errCall.isError).toBe(true)
          expect(errCall.details).toMatchObject({ responded: false, code: 'no_obligation' })
        }
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      maxDirectResponseReminders: 2,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const subA = await mgr.api.create({ name: 'Sub A', about: '', parentBotId: owner.id })
    const subB = await mgr.api.create({ name: 'Sub B', about: '', parentBotId: owner.id })
    ownerId = owner.id
    subAId = subA.id
    subBId = subB.id

    await mgr.api.prompt(owner.id, 'START_FANOUT')

    const db = mgr.getDb()!
    await waitFor(
      () => {
        const waits = db.listWaitTasksByTeamEvent(owner.id, postSeq)
        return (
          waits.length === 2 &&
          waits.every((w) => w.status === 'completed' || w.status === 'failed') &&
          ownerRepliedToSubA &&
          ownerSystemWakes.length >= 1
        )
      },
      Boolean,
      8_000,
    )

    // Sub A got 1 reminder then replied -> team_wait completed with outcome='replied' and responseTeamSeq!
    expect(subAPrompts).toHaveLength(2)
    expect(subAPrompts[1]).toContain('Reminder (1/2)')
    const waitA = db.getWaitTaskByTeamEvent(owner.id, postSeq, subAId)!
    expect(waitA.status).toBe('completed')
    expect(waitA.outcome).toBe('replied')
    expect(typeof waitA.responseTeamSeq).toBe('number')

    // Sub B got 2 reminders (3 total steps) and never responded -> team_wait failed with outcome='no_reply'!
    expect(subBPrompts).toHaveLength(3)
    expect(subBPrompts[1]).toContain('Reminder (1/2)')
    expect(subBPrompts[2]).toContain('Reminder (2/2)')
    const waitB = db.getWaitTaskByTeamEvent(owner.id, postSeq, subBId)!
    expect(waitB.status).toBe('failed')
    expect(waitB.outcome).toBe('no_reply')

    // Verify bot.turn.settled events NEVER contain private final assistant text!
    const team = await mgr.api.getTeam(owner.id)
    const settledEvents = team.events.filter(
      (e): e is Extract<typeof e, { type: 'bot.turn.settled' }> => e.type === 'bot.turn.settled',
    )
    const subASettle = settledEvents.find((e) => e.payload.botId === subAId)!
    const subBSettle = settledEvents.find((e) => e.payload.botId === subBId)!
    expect(subASettle.payload.responseOutcome).toBe('replied')
    expect(subASettle.payload.responseTeamSeq).toBe(waitA.responseTeamSeq)
    expect(subASettle.payload.summary).not.toContain('PRIVATE_SUB_A')
    expect(subBSettle.payload.responseOutcome).toBe('no_reply')
    expect(subBSettle.payload.summary).not.toContain('PRIVATE_SUB_B')

    // Leader was NOT sent a duplicate team-settle wake for Sub A (Sub A already woke Leader via message.posted),
    // ONLY for Sub B (unsatisfied obligation)!
    expect(ownerSystemWakes.every((w) => !w.includes(`team member "Sub A"`))).toBe(true)
    expect(ownerSystemWakes.some((w) => w.includes('Sub B'))).toBe(true)
  })

  it('reconciles active team_wait records on startup strictly from persisted response evidence, never from bot.turn.settled alone', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // 1. Seed a real v30 database and verify forward v30 -> v31 -> v33 migration + FTS5 backfill + integrity!
    const raw = openSqliteConnection(dbPath)
    migrateDatabase(raw, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 30),
      backup: { mode: 'none' },
    })
    const nowMs = Date.now()
    raw.prepare(`
      INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, about, settings, greeted, unread)
      VALUES (?, ?, ?, ?, ?, '', '{}', 0, 0)
    `).run('root-1', 'Lead', null, nowMs, nowMs)
    raw.prepare(`
      INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, about, settings, greeted, unread)
      VALUES (?, ?, ?, ?, ?, '', '{}', 0, 0)
    `).run('sub-1', 'Alpha', 'root-1', nowMs, nowMs)
    raw.prepare(`
      INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, about, settings, greeted, unread)
      VALUES (?, ?, ?, ?, ?, '', '{}', 0, 0)
    `).run('sub-2', 'Beta', 'root-1', nowMs, nowMs)
    raw.prepare(`
      INSERT INTO bot_channel_events (channel_id, seq, type, actor_bot_id, payload, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'root-1',
      1,
      'message.posted',
      'root-1',
      JSON.stringify({
        senderBotId: 'root-1',
        senderNameAtSend: 'Lead',
        recipientBotId: 'sub-1',
        mentions: [{ botId: 'sub-1', nameAtSend: 'Alpha' }],
        text: 'LEGACY_PRE_MIGRATION_KEYWORD deploy checklist',
      }),
      nowMs,
    )
    raw.close()

    const migratedDb = openBotsDb(dbPath)
    expect(migratedDb.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    // Backfilled FTS5 finds pre-migration event immediately!
    const preHits = migratedDb.searchTeamEvents('root-1', { query: 'LEGACY_PRE_MIGRATION_KEYWORD' })
    expect(preHits).toHaveLength(1)
    expect(preHits[0].event.seq).toBe(1)

    // Widened unique index permits two independent team_wait tasks for the same (owner, team, seq) targeting sub-1 & sub-2!
    const wt1 = migratedDb.createWaitTask({
      id: 'wt-replied',
      ownerBotId: 'root-1',
      kind: 'team_wait',
      targetBotId: 'sub-1',
      targetBotName: 'Alpha',
      teamId: 'root-1',
      teamSeq: 1,
      targetTurnId: 'turn-sub-1',
      status: 'running',
      createdAt: nowMs,
    })
    const wt2 = migratedDb.createWaitTask({
      id: 'wt-settle-only',
      ownerBotId: 'root-1',
      kind: 'team_wait',
      targetBotId: 'sub-2',
      targetBotName: 'Beta',
      teamId: 'root-1',
      teamSeq: 1,
      targetTurnId: 'turn-sub-2',
      status: 'running',
      createdAt: nowMs,
    })
    expect(wt1.created).toBe(true)
    expect(wt2.created).toBe(true)

    // Persist exact message.posted reply evidence for sub-1's turn-sub-1
    const replyEv = migratedDb.appendTeamEvent({
      teamId: 'root-1',
      type: 'message.posted',
      actorBotId: 'sub-1',
      payload: {
        senderBotId: 'sub-1',
        senderNameAtSend: 'Alpha',
        mentions: [],
        replyToSeq: 1,
        text: 'Checklist verified.',
        sourceTurnId: 'turn-sub-1',
      },
      at: nowMs + 100,
    })

    // Persist ONLY bot.turn.settled (NO reply / NO respond_to_team_message tool result) for sub-2's turn-sub-2!
    migratedDb.appendTeamEvent({
      teamId: 'root-1',
      type: 'bot.turn.settled',
      actorBotId: 'sub-2',
      payload: {
        botId: 'sub-2',
        botNameAtSend: 'Beta',
        parentBotId: 'root-1',
        status: 'completed',
        summary: 'Team turn settled.',
        sourceTurnId: 'turn-sub-2',
      },
      at: nowMs + 120,
    })
    migratedDb.close()

    const fake = createFakeChannelV2Backend({})
    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dir, emitEvent: () => undefined })
    closeables.push(() => mgr.shutdown())

    const reconciled = mgr.reconcileWaitTasksOnStartup()
    expect(reconciled.completed).toBe(1)
    expect(reconciled.failed).toBe(1)

    const dbAfter = mgr.getDb()!
    const w1After = dbAfter.getWaitTask('wt-replied')!
    expect(w1After.status).toBe('completed')
    expect(w1After.outcome).toBe('replied')
    expect(w1After.responseTeamSeq).toBe(replyEv.seq)

    // sub-2 MUST NOT be completed from bot.turn.settled alone -> failed as interrupted!
    const w2After = dbAfter.getWaitTask('wt-settle-only')!
    expect(w2After.status).toBe('failed')
    expect(w2After.outcome).toBe('interrupted')
  })

  it('coalesces multiple queued team-settle leader wakes into one durable inbox item while preserving every bot.turn.settled event', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let subAId = ''
    let subBId = ''
    let releaseOwner!: () => void
    const ownerGate = new Promise<void>((resolve) => {
      releaseOwner = resolve
    })
    let ownerBusyResolve!: () => void
    const ownerBusy = new Promise<void>((resolve) => {
      ownerBusyResolve = resolve
    })
    const ownerSettleWakePrompts: string[] = []

    const fake = createFakeChannelV2Backend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('POST_AND_HOLD')) {
          await callTool('post_team_message', { text: '@sub-a @sub-b FYI status update' })
          ownerBusyResolve()
          await ownerGate
        } else if (sessionId === subAId || sessionId === subBId) {
          await callTool('respond_to_team_message', { noResponse: true })
        } else if (sessionId === ownerId && message.includes('System message (Team')) {
          ownerSettleWakePrompts.push(message)
        }
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dir, emitEvent: () => undefined })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const subA = await mgr.api.create({ name: 'Sub A', about: '', parentBotId: owner.id })
    const subB = await mgr.api.create({ name: 'Sub B', about: '', parentBotId: owner.id })
    ownerId = owner.id
    subAId = subA.id
    subBId = subB.id

    const ownerRunPromise = mgr.api.prompt(owner.id, 'POST_AND_HOLD')
    await ownerBusy

    // Wait until BOTH Sub A and Sub B have appended their canonical bot.turn.settled events while Leader is still busy!
    const db = mgr.getDb()!
    await waitFor(
      () =>
        db
          .listTeamEventsPage(owner.id, { limit: 50 })
          .events.filter((e) => e.type === 'bot.turn.settled').length === 2,
      Boolean,
    )
    // Give async wake enqueue/coalesce a tick while Leader is held busy.
    await new Promise((r) => setTimeout(r, 80))

    // Leader should have AT MOST 1 coalesced queued team-settle wake!
    const ownerQueued = (await mgr.api.open(owner.id)).transcript.queued ?? []
    expect(ownerQueued).toHaveLength(1)
    expect(ownerQueued[0].text).toContain('2 team member turns settled')

    releaseOwner()
    await ownerRunPromise
    await waitFor(() => ownerSettleWakePrompts.length === 1, Boolean)
    expect(ownerSettleWakePrompts[0]).toContain('Sub A')
    expect(ownerSettleWakePrompts[0]).toContain('Sub B')
  })
})

describe('8. Full read_team projection, batch budgeting, cursor-neutral get_team_event, and FTS5 search_team', () => {
  it('returns full untruncated (>140 char) projected text in read_team, bounds batches atomically, paginates oversized events via get_team_event, and searches via FTS5 without moving cursor or leaking private history', async () => {
    const dir = await makeTempDir()
    const toolResults: Record<string, FakeToolResult> = {}
    let ownerId = ''
    let workerId = ''
    let otherRootId = ''
    const longBody = `FULL_START_MARKER ${'A'.repeat(260)} MIDDLE_UNIQUE_TOKEN ${'B'.repeat(260)} FULL_END_MARKER`
    let longSeq = 0
    let replySeq = 0

    const fake = createFakeChannelV2Backend({
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('RUN_RETRIEVAL_TESTS')) {
          // 1. read_team with tight 700-char budget returns first event with full >140 text,
          // stops before second event, and advances cursor ONLY to the last returned event!
          toolResults.read1 = await callTool('read_team', {})
          toolResults.read2 = await callTool('read_team', {})

          // 2. Cursor-neutral get_team_event with offset/maxChars chunking
          toolResults.chunk1 = await callTool('get_team_event', { seq: longSeq, offset: 0, maxChars: 120 })
          toolResults.chunk2 = await callTool('get_team_event', { seq: longSeq, offset: 120, maxChars: 120 })

          // 3. Cursor-neutral search_team: FTS5 query, actor filter (by renamed name!), replyToSeq filter, and filter-only mode
          toolResults.searchFts = await callTool('search_team', { query: 'MIDDLE_UNIQUE_TOKEN' })
          toolResults.searchRenamedActor = await callTool('search_team', { actor: '@renamed-analyst' })
          toolResults.searchByReply = await callTool('search_team', { replyToSeq: longSeq })
          toolResults.searchPrivateLeak = await callTool('search_team', { query: 'PRIVATE_CHAT_SECRET_XYZ' })
          toolResults.searchCrossTeam = await callTool('search_team', { query: 'FOREIGN_TEAM_SECRET_999' })
        }
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      readTeamMaxChars: 700,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const worker = await mgr.api.create({ name: 'Analyst', about: '', parentBotId: owner.id })
    const otherRoot = await mgr.api.create({ name: 'Foreign Lead', about: '' })
    ownerId = owner.id
    workerId = worker.id
    otherRootId = otherRoot.id

    const db = mgr.getDb()!
    // Seed private history that MUST NEVER appear in search_team
    db.insertMessage(owner.id, { kind: 'user', text: 'PRIVATE_CHAT_SECRET_XYZ' }, Date.now())
    // Seed foreign team event that MUST NEVER appear in owner's search_team
    db.appendTeamEvent({
      teamId: otherRootId,
      type: 'message.posted',
      actorBotId: otherRootId,
      payload: {
        senderBotId: otherRootId,
        senderNameAtSend: 'Foreign Lead',
        mentions: [],
        text: 'FOREIGN_TEAM_SECRET_999',
      },
      at: Date.now(),
    })

    // Seed two team events (>140 chars each) so batch char budget (700) splits them across two read_team calls
    const ev1 = db.appendTeamEvent({
      teamId: owner.id,
      type: 'message.posted',
      actorBotId: owner.id,
      payload: {
        senderBotId: owner.id,
        senderNameAtSend: 'Owner',
        mentions: [{ botId: workerId, nameAtSend: 'Analyst' }],
        text: `@Analyst ${longBody}`,
      },
      at: Date.now(),
    })
    longSeq = ev1.seq

    const ev2 = db.appendTeamEvent({
      teamId: owner.id,
      type: 'message.posted',
      actorBotId: workerId,
      payload: {
        senderBotId: workerId,
        senderNameAtSend: 'Analyst',
        mentions: [],
        replyToSeq: longSeq,
        replyToAuthorBotId: owner.id,
        replyToAuthorNameAtSend: 'Owner',
        replyToPreview: 'FULL_START_MARKER...',
        text: `SECOND_EVENT_TEXT ${'C'.repeat(300)}`,
      },
      at: Date.now() + 10,
    })
    replySeq = ev2.seq

    // Rename Analyst -> Renamed Analyst to verify live projection + actor filter resolution after rename!
    await mgr.api.update(worker.id, { name: 'Renamed Analyst' })

    // Set owner's cursor right before ev1
    db.setTeamCursor(owner.id, owner.id, longSeq - 1)

    await mgr.api.prompt(owner.id, 'RUN_RETRIEVAL_TESTS')
    await waitFor(() => Boolean(toolResults.searchCrossTeam), Boolean)

    // 1. read_team returned FULL projected text (>140 chars!) with renamed display name and split batch accurately
    expect(toolResults.read1.isError).toBe(false)
    expect(toolResults.read1.text).toContain('FULL_START_MARKER')
    expect(toolResults.read1.text).toContain('MIDDLE_UNIQUE_TOKEN')
    expect(toolResults.read1.text).toContain('FULL_END_MARKER')
    expect(toolResults.read1.text).toContain('Renamed Analyst')
    const r1Details = toolResults.read1.details as { highWaterMark: number; hasMore: boolean; events: Array<{ seq: number }> }
    expect(r1Details.events.map((e) => e.seq)).toEqual([longSeq])
    expect(r1Details.highWaterMark).toBe(longSeq)
    expect(r1Details.hasMore).toBe(true)

    expect(toolResults.read2.isError).toBe(false)
    expect(toolResults.read2.text).toContain('SECOND_EVENT_TEXT')

    // 2. get_team_event deterministic chunking without moving cursor
    const cursorBeforeNeutral = db.getTeamCursor(owner.id, owner.id)?.lastSeenSeq
    const c1Details = toolResults.chunk1.details as {
      offset: number
      returnedChars: number
      hasMore: boolean
      nextOffset: number | null
      content: string
    }
    const c2Details = toolResults.chunk2.details as {
      offset: number
      returnedChars: number
      content: string
    }
    expect(c1Details.offset).toBe(0)
    expect(c1Details.returnedChars).toBe(120)
    expect(c1Details.hasMore).toBe(true)
    expect(c1Details.nextOffset).toBe(120)
    expect(c2Details.offset).toBe(120)
    expect(c1Details.content + c2Details.content).toContain('FULL_START_MARKER')
    expect(db.getTeamCursor(owner.id, owner.id)?.lastSeenSeq).toBe(cursorBeforeNeutral)

    // 3. FTS5 search_team results + strict isolation
    const ftsDetails = toolResults.searchFts.details as { hits: Array<{ seq: number }> }
    expect(ftsDetails.hits.map((h) => h.seq)).toEqual([longSeq])

    const actorDetails = toolResults.searchRenamedActor.details as { hits: Array<{ seq: number }> }
    expect(actorDetails.hits.some((h) => h.seq === replySeq)).toBe(true)

    const replyDetails = toolResults.searchByReply.details as { hits: Array<{ seq: number }> }
    expect(replyDetails.hits.map((h) => h.seq)).toEqual([replySeq])

    const privateDetails = toolResults.searchPrivateLeak.details as { hits: Array<{ seq: number }> }
    expect(privateDetails.hits).toHaveLength(0)

    const foreignDetails = toolResults.searchCrossTeam.details as { hits: Array<{ seq: number }> }
    expect(foreignDetails.hits).toHaveLength(0)

    // Verify FTS5 integrity holds even after root bot deletion (cascade delete of bot_team_events)!
    await mgr.api.delete(otherRoot.id)
    const rawCheck = openSqliteConnection(path.join(dir, 'bots.sqlite'))
    try {
      expect(() => verifyBotsFtsIntegrity(rawCheck)).not.toThrow()
    } finally {
      rawCheck.close()
    }
  })

  it('sanitizes replyToPreview local paths for Remote Web and renders 0/1/N mentions in summary & read formatters', () => {
    const ev = {
      teamId: 'c1',
      seq: 5,
      type: 'message.posted' as const,
      actorBotId: 'b1',
      payload: {
        senderBotId: 'b1',
        senderNameAtSend: 'Lead',
        mentions: [
          { botId: 'b2', nameAtSend: 'Alpha' },
          { botId: 'b3', nameAtSend: 'Beta' },
        ],
        replyToSeq: 2,
        replyToAuthorBotId: 'b2',
        replyToAuthorNameAtSend: 'Alpha',
        replyToPreview: 'Check /Users/alice/secret/file.ts please',
        text: 'Looping in @Alpha and @Beta on /Users/alice/secret/file.ts',
      },
      at: 1_700_000_000_000,
    }
    const sanitized = sanitizeBotTeamEventForWeb(ev)
    expect(sanitized.type).toBe('message.posted')
    if (sanitized.type === 'message.posted') {
      expect(sanitized.payload.text).not.toContain('/Users/alice')
      expect(sanitized.payload.replyToPreview).not.toContain('/Users/alice')
    }
    const summary = formatTeamEventSummary(ev)
    expect(summary).toContain('↩ #2')
    expect(summary).toContain('@alpha, @beta')

    const full = formatTeamEventForReadTool(ev)
    expect(full.rendered).toContain('reply to #2 by @alpha')
    expect(full.rendered).toContain('@alpha, @beta')
  })
})

describe('9. CLI MCP bridge parity for all team v2 tools', () => {
  it('exposes identical schemas and policy enforcement for post_team_message, respond_to_team_message, read_team, get_team_event, and search_team over the local MCP bridge', async () => {
    const dir = await makeTempDir()
    const sharedCatalog = new BotToolRegistry()
    const fake = createFakeChannelV2Backend({})
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      toolCatalog: sharedCatalog,
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'CliOwner', about: '' })
    const bridge = createBotMcpBridgeServer()
    closeables.push(() => bridge.close())

    const session = await bridge.registerSession({
      botId: owner.id,
      getBotName: () => owner.name,
      homeDir: owner.homeDir,
      registry: sharedCatalog,
      getProfileIdentity: defaultBotProfileIdentity,
      emit: () => undefined,
    })
    closeables.push(() => session.revoke())

    const listRes = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } }
    const toolMap = new Map(listJson.result.tools.map((t) => [t.name, t]))

    expect(toolMap.has('post_team_message')).toBe(true)
    expect(toolMap.has('respond_to_team_message')).toBe(true)
    expect(toolMap.has('read_team')).toBe(true)
    expect(toolMap.has('get_team_event')).toBe(true)
    expect(toolMap.has('search_team')).toBe(true)

    // Legacy channel tool names must NEVER be advertised in MCP tools/list.
    expect(toolMap.has('post_channel_message')).toBe(false)
    expect(toolMap.has('respond_to_channel_message')).toBe(false)
    expect(toolMap.has('read_channel')).toBe(false)
    expect(toolMap.has('get_channel_event')).toBe(false)
    expect(toolMap.has('search_channel')).toBe(false)

    // Verify removed properties are absent from MCP schemas
    const postProps = Object.keys(toolMap.get('post_team_message')!.inputSchema.properties)
    expect(postProps.sort()).toEqual(['attachments', 'replyToSeq', 'text'])
    const respondProps = Object.keys(toolMap.get('respond_to_team_message')!.inputSchema.properties)
    expect(respondProps.sort()).toEqual(['attachments', 'noResponse', 'text'])

    // Call post_team_message with removed `mention` param via MCP -> rejected with invalid_args
    const badCallRes = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'post_team_message', arguments: { mention: '@CliOwner', text: 'hi' } },
      }),
    })
    const badJson = (await badCallRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    expect(badJson.result.isError).toBe(true)
    expect(badJson.result.content[0].text).toContain('removed recipient parameter')

    // Zero-recipient post via MCP -> succeeds, then retrievable via get_team_event and search_team!
    const okPostRes = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'post_team_message', arguments: { text: 'MCP_ZERO_RECIPIENT_POST_TOKEN' } },
      }),
    })
    const okPostJson = (await okPostRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    expect(okPostJson.result.isError).toBeFalsy()
    expect(okPostJson.result.content[0].text).toContain('no recipients woken')

    const searchRes = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'search_team', arguments: { query: 'MCP_ZERO_RECIPIENT_POST_TOKEN' } },
      }),
    })
    const searchJson = (await searchRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    expect(searchJson.result.isError).toBeFalsy()
    expect(searchJson.result.content[0].text).toContain('MCP_ZERO_RECIPIENT_POST_TOKEN')
  })

  it('reconciles active team_wait from persisted respond_to_team_message({ noResponse: true }) tool row tied to targetTurnId and rejects unrelated turns', async () => {
    const dir = await makeTempDir()
    const fake = createFakeChannelV2Backend({})
    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dir, emitEvent: () => undefined })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const subA = await mgr.api.create({ name: 'Sub A', about: '', parentBotId: owner.id })
    const subB = await mgr.api.create({ name: 'Sub B', about: '', parentBotId: owner.id })
    const db = mgr.getDb()!
    const nowMs = Date.now()

    const ev = db.appendTeamEvent({
      teamId: owner.id,
      type: 'message.posted',
      actorBotId: owner.id,
      payload: {
        senderBotId: owner.id,
        senderNameAtSend: 'Owner',
        mentions: [
          { botId: subA.id, nameAtSend: 'Sub A' },
          { botId: subB.id, nameAtSend: 'Sub B' },
        ],
        text: '@sub-a @sub-b FYI',
      },
      at: nowMs,
    })

    // Sub A has a persisted respond_to_team_message tool row tied to its exact turnId -> reconciles as completed (no_response).
    db.createWaitTask({
      id: 'wt-noresp-ok',
      ownerBotId: owner.id,
      kind: 'team_wait',
      targetBotId: subA.id,
      targetBotName: 'Sub A',
      teamId: owner.id,
      teamSeq: ev.seq,
      targetTurnId: 'turn-subA-exact',
      status: 'running',
      createdAt: nowMs,
    })
    db.insertMessage(
      subA.id,
      {
        kind: 'tool',
        id: 'tc-noresp-1',
        name: 'respond_to_team_message',
        summary: 'no response',
        status: 'done',
        output: `Closed team message #${ev.seq} with no response.`,
        teamResponse: {
          responded: true,
          mode: 'no_response',
          teamId: owner.id,
          teamSeq: ev.seq,
          turnId: 'turn-subA-exact',
        },
      },
      nowMs + 50,
    )

    // Sub B has a persisted respond_to_team_message row from an UNRELATED turnId -> MUST NOT complete, fails as interrupted!
    db.createWaitTask({
      id: 'wt-noresp-wrong-turn',
      ownerBotId: owner.id,
      kind: 'team_wait',
      targetBotId: subB.id,
      targetBotName: 'Sub B',
      teamId: owner.id,
      teamSeq: ev.seq,
      targetTurnId: 'turn-subB-expected',
      status: 'running',
      createdAt: nowMs,
    })
    db.insertMessage(
      subB.id,
      {
        kind: 'tool',
        id: 'tc-noresp-other',
        name: 'respond_to_team_message',
        summary: 'no response',
        status: 'done',
        output: `Closed team message #${ev.seq} with no response.`,
        teamResponse: {
          responded: true,
          mode: 'no_response',
          teamId: owner.id,
          teamSeq: ev.seq,
          turnId: 'turn-subB-OTHER',
        },
      },
      nowMs + 50,
    )

    const res = mgr.reconcileWaitTasksOnStartup()
    expect(res.completed).toBe(1)
    expect(res.failed).toBe(1)
    expect(db.getWaitTask('wt-noresp-ok')).toMatchObject({ status: 'completed', outcome: 'no_response' })
    expect(db.getWaitTask('wt-noresp-wrong-turn')).toMatchObject({ status: 'failed', outcome: 'interrupted' })
  })

  it('allows sibling-safe precision cancellation of one recipient team_wait without affecting sibling recipients', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let subAId = ''
    let subBId = ''
    let postSeq = 0
    let subAStartedResolve!: () => void
    const subAStarted = new Promise<void>((r) => {
      subAStartedResolve = r
    })
    let releaseSubA!: () => void
    const subAGate = new Promise<void>((r) => {
      releaseSubA = r
    })
    let releaseSubB!: () => void
    const subBGate = new Promise<void>((r) => {
      releaseSubB = r
    })
    let subBStartedResolve!: () => void
    const subBStarted = new Promise<void>((r) => {
      subBStartedResolve = r
    })

    const fake = createFakeChannelV2Backend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('POST_BOTH')) {
          const res = await callTool('post_team_message', { text: '@sub-a @sub-b parallel task' })
          postSeq = Number((res.details as { teamSeq?: number })?.teamSeq ?? 0)
        } else if (sessionId === subAId) {
          subAStartedResolve()
          await subAGate
        } else if (sessionId === subBId) {
          subBStartedResolve()
          await subBGate
          await callTool('respond_to_team_message', { noResponse: true })
        }
        emit({ type: 'text', delta: 'done' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dir, emitEvent: () => undefined })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const subA = await mgr.api.create({ name: 'Sub A', about: '', parentBotId: owner.id })
    const subB = await mgr.api.create({ name: 'Sub B', about: '', parentBotId: owner.id })
    ownerId = owner.id
    subAId = subA.id
    subBId = subB.id

    await mgr.api.prompt(owner.id, 'POST_BOTH')
    await Promise.all([subAStarted, subBStarted])
    await waitFor(() => postSeq > 0, Boolean)

    const db = mgr.getDb()!
    const waitA = db.getWaitTaskByTeamEvent(owner.id, postSeq, subAId)!
    const waitB = db.getWaitTaskByTeamEvent(owner.id, postSeq, subBId)!
    expect(waitA.status).toBe('running')
    expect(waitB.status).toBe('running')

    // Cancel ONLY Sub A's wait task (mark cancelled first just like botTasks.ts, then abort Sub A) -> leaves Sub B running!
    db.cancelWaitTask(waitA.id, { cancelledBy: 'user', finishedAt: Date.now() })
    const cancelRes = await mgr.cancelWaitTarget({
      targetBotId: subAId,
      waitTaskId: waitA.id,
      targetInboxId: waitA.targetInboxId,
      targetTurnId: waitA.targetTurnId,
    })
    expect(cancelRes.targetTurnAborted).toBe(true)
    releaseSubA()

    // Sub B is completely unaffected and completes cleanly!
    releaseSubB()
    await waitFor(() => db.getWaitTask(waitB.id)?.status === 'completed', Boolean)
    expect(db.getWaitTask(waitA.id)?.status).toBe('cancelled')
    expect(db.getWaitTask(waitB.id)).toMatchObject({ status: 'completed', outcome: 'no_response' })
  })

  it('exempts respond_to_team_message({ noResponse: true }) when hop depth cap is reached while blocking textual replies with guidance', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let workerId = ''
    let blockedTextRes: FakeToolResult | null = null
    let silentCloseRes: FakeToolResult | null = null
    let postSeq = 0

    const fake = createFakeChannelV2Backend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('PING_AT_MAX_HOPS')) {
          const res = await callTool('post_team_message', { text: '@Worker ping at hop limit' })
          expect(res.isError).toBe(false)
          postSeq = Number((res.details as { teamSeq?: number })?.teamSeq ?? 0)
        } else if (sessionId === workerId && message.includes('ping at hop limit')) {
          // maxHops = 1 so worker is already at depth 1 >= 1:
          // Textual respond_to_team_message is blocked with { noResponse: true } hint!
          blockedTextRes = await callTool('respond_to_team_message', { text: 'Cannot post at max hops' })
          // Silent close with { noResponse: true } MUST succeed!
          silentCloseRes = await callTool('respond_to_team_message', { noResponse: true })
        }
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dir,
      communicationGuard: { maxHops: 1, maxCallsPerHour: 10, maxTokensPerHour: 100_000 },
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const worker = await mgr.api.create({ name: 'Worker', about: '', parentBotId: owner.id })
    ownerId = owner.id
    workerId = worker.id

    await mgr.api.prompt(owner.id, 'PING_AT_MAX_HOPS')
    await waitFor(() => Boolean(blockedTextRes && silentCloseRes), Boolean)

    expect(blockedTextRes!.isError).toBe(true)
    expect(blockedTextRes!.text).toContain('noResponse: true')
    expect(silentCloseRes!.isError).toBe(false)
    const wait = mgr.getDb()!.getWaitTaskByTeamEvent(owner.id, postSeq, workerId)!
    expect(wait.status).toBe('completed')
    expect(wait.outcome).toBe('no_response')
  })

  it('returns cross-tool hints when respond_to_message is called on a team turn or respond_to_team_message is called on a direct turn', async () => {
    const dir = await makeTempDir()
    let ownerId = ''
    let workerId = ''
    let wrongDirectOnTeam: FakeToolResult | null = null
    let wrongTeamOnDirect: FakeToolResult | null = null
    let directSendRes: FakeToolResult | null = null

    const fake = createFakeChannelV2Backend({
      enforceBeforeSettle: true,
      onPrompt: async ({ sessionId, message, emit, callTool }) => {
        if (sessionId === ownerId && message.includes('SEND_BOTH_KINDS')) {
          await callTool('post_team_message', { text: '@Worker team ping' })
        } else if (sessionId === ownerId && message.includes('SEND_DIRECT')) {
          directSendRes = await callTool('message_bot', { botId: workerId, text: 'direct ping' })
        } else if (sessionId === workerId && message.includes('team ping')) {
          wrongDirectOnTeam = await callTool('respond_to_message', { text: 'wrong tool' })
          await callTool('respond_to_team_message', { noResponse: true })
        } else if (sessionId === workerId && message.includes('direct ping')) {
          wrongTeamOnDirect = await callTool('respond_to_team_message', { text: 'wrong tool' })
          await callTool('respond_to_message', { noResponse: true })
        }
        emit({ type: 'text', delta: 'ok' })
        emit({ type: 'message_end' })
      },
    })

    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dir, emitEvent: () => undefined })
    closeables.push(() => mgr.shutdown())

    const owner = await mgr.api.create({ name: 'Owner', about: '' })
    const worker = await mgr.api.create({ name: 'Worker', about: '', parentBotId: owner.id })
    ownerId = owner.id
    workerId = worker.id

    await mgr.api.prompt(owner.id, 'SEND_BOTH_KINDS')
    await waitFor(() => ({ wrongDirectOnTeam, calls: fake.promptCalls.length }), (v) => Boolean(v.wrongDirectOnTeam), 2_000)
    expect(wrongDirectOnTeam!.isError).toBe(true)
    expect(wrongDirectOnTeam!.text).toContain('respond_to_team_message')

    await mgr.api.prompt(owner.id, 'SEND_DIRECT')
    await waitFor(() => ({ wrongTeamOnDirect, directSendRes }), (v) => Boolean(v.wrongTeamOnDirect), 2_000)
    expect(wrongTeamOnDirect!.isError).toBe(true)
    expect(wrongTeamOnDirect!.text).toContain('respond_to_message')
  })

  it(
    'exercises a live backend: "cli-agent" sub-bot through cliBotBackend beforeSettle team reminders, MCP bridge beforeToolCall enforcement, persisted respond_to_team_message evidence/wait completion, and attached CLI conversation reset',
    async () => {
      const dir = await makeTempDir('opengit-ch-v2-cli-')
      const binDir = await makeTempDir('opengit-fake-agy-ch-v2-')
      const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
      const sharedCatalog = new BotToolRegistry()
      let ownerId = ''
      let cliSubId = ''
      let post1Seq = 0
      let post2Seq = 0
      let ownerReceivedCliReply = false
      const ownerSystemWakes: string[] = []

      const fake = createFakeChannelV2Backend({
        enforceBeforeSettle: true,
        onPrompt: async ({ sessionId, message, emit, callTool }) => {
          if (sessionId === ownerId && message.includes('PING_CLI_1')) {
            const res = await callTool('post_team_message', {
              text: '@cli-worker run team audit #1',
            })
            expect(res.isError).toBe(false)
            post1Seq = Number((res.details as { teamSeq?: number })?.teamSeq ?? 0)
          } else if (sessionId === ownerId && message.includes('PING_CLI_2')) {
            const res = await callTool('post_team_message', {
              text: '@cli-worker FYI post-reset note',
            })
            expect(res.isError).toBe(false)
            post2Seq = Number((res.details as { teamSeq?: number })?.teamSeq ?? 0)
          } else if (sessionId === ownerId && message.includes('CLI_TEAM_REPLY_VERIFIED')) {
            ownerReceivedCliReply = true
            const closeRes = await callTool('respond_to_team_message', { noResponse: true })
            expect(closeRes.isError).toBe(false)
          } else if (sessionId === ownerId && message.includes('System message (Team')) {
            ownerSystemWakes.push(message)
          }
          emit({ type: 'text', delta: 'ok' })
          emit({ type: 'message_end' })
        },
      })

      const mgr = createBotsApi({
        backend: fake.backend,
        dataDir: () => dir,
        toolCatalog: sharedCatalog,
        antigravityCliBin: fakeCli.binPath,
        cliBotTimings: {
          readyAfterOutputMs: 120,
          cancelGraceMs: 450,
          compactionTimeoutMs: 4_000,
          slashCommandSettleMs: 180,
          activeSyncPollMs: 60,
          submitDelayMs: 25,
        },
        maxDirectResponseReminders: 2,
        emitEvent: () => undefined,
      })
      closeables.push(() => mgr.shutdown())

      // Script the persistent interactive CLI sub-bot:
      // - Turn 0 (initial team message): attempts removed `mention` param on `post_team_message` AND
      //   calls wrong tool `respond_to_message` via real MCP bridge (both blocked by beforeToolCall policy!),
      //   then finishes with plain text only -> triggers cliBotBackend beforeSettle Reminder (1/2)!
      // - Turn 1 (continuation on same PID): calls `respond_to_team_message` via MCP bridge -> succeeds!
      // - Turn 2 (after attached CLI newConversation reset): closes second team message with `{ noResponse: true }`!
      await fakeCli.setScript({
        conversationId: 'agy-team-v2-parity-1',
        turns: [
          {
            mcpCalls: [
              { name: 'post_team_message', args: { mention: '@Owner', text: 'legacy param attempt' } },
              { name: 'respond_to_message', args: { text: 'wrong direct tool on team turn' } },
            ],
            response: 'PRIVATE_CLI_SCRATCHPAD_NEVER_LEAK',
          },
          {
            mcpCalls: [
              {
                name: 'respond_to_team_message',
                args: { text: 'CLI_TEAM_REPLY_VERIFIED: audit passed via MCP.' },
              },
            ],
            response: 'PRIVATE_CLI_AFTER_REPLY_NEVER_LEAK',
          },
        ],
      })

      const owner = await mgr.api.create({ name: 'Owner', about: '' })
      const cliSub = await mgr.api.create({
        name: 'CLI Worker',
        about: 'CLI-backed team worker',
        parentBotId: owner.id,
        backend: 'cli-agent',
        harnessId: 'antigravity',
        cliModel: 'gemini-2.5-pro',
        cliReasoningEffort: 'medium',
      })
      ownerId = owner.id
      cliSubId = cliSub.id

      // 1. Trigger team message -> CLI sub-bot runs Turn 0 (MCP policy blocks + plain text -> beforeSettle reminder)
      //    and Turn 1 (MCP respond_to_team_message) on the SAME persistent interactive process!
      await mgr.api.prompt(owner.id, 'PING_CLI_1')

      const db = mgr.getDb()!
      await waitFor(
        async () => {
          const wait1 = post1Seq > 0 ? db.getWaitTaskByTeamEvent(owner.id, post1Seq, cliSubId) : null
          const subDetail = await mgr.api.open(cliSubId)
          return Boolean(
            ownerReceivedCliReply &&
              wait1?.status === 'completed' &&
              !subDetail.bot.busy,
          )
        },
        Boolean,
        15_000,
      )

      // Verify persistent single PTY process received Turn 0 + Reminder (1/2) continuation!
      const procsAfterTurn1 = await fakeCli.readProcesses()
      expect(procsAfterTurn1).toHaveLength(1)
      const turnsAfterTurn1 = (await fakeCli.readTurns()).filter((t) => t.kind === 'prompt')
      expect(turnsAfterTurn1).toHaveLength(2)
      expect(new Set(turnsAfterTurn1.map((t) => t.pid)).size).toBe(1)
      expect(turnsAfterTurn1[1].prompt).toContain('Reminder (1/2)')
      expect(turnsAfterTurn1[1].prompt).toContain('respond_to_team_message')

      // Verify MCP bridge beforeToolCall policy rejections were recorded as tool errors in CLI bot transcript!
      const cliDetail1 = await mgr.api.open(cliSubId)
      const blockedLegacyPost = cliDetail1.transcript.items.find(
        (i) => i.kind === 'tool' && i.name === 'post_team_message',
      )
      expect(blockedLegacyPost && blockedLegacyPost.kind === 'tool' && blockedLegacyPost.status === 'error').toBe(true)
      expect(blockedLegacyPost && blockedLegacyPost.kind === 'tool' ? blockedLegacyPost.output : '').toContain(
        'removed recipient parameter',
      )
      const blockedDirectResp = cliDetail1.transcript.items.find(
        (i) => i.kind === 'tool' && i.name === 'respond_to_message',
      )
      expect(blockedDirectResp && blockedDirectResp.kind === 'tool' && blockedDirectResp.status === 'error').toBe(true)
      expect(blockedDirectResp && blockedDirectResp.kind === 'tool' ? blockedDirectResp.output : '').toContain(
        'respond_to_team_message',
      )

      // Verify team_wait completed with 'replied' + responseTeamSeq and persisted teamResponse tool evidence!
      const wait1 = db.getWaitTaskByTeamEvent(owner.id, post1Seq, cliSubId)!
      expect(wait1.status).toBe('completed')
      expect(wait1.outcome).toBe('replied')
      expect(typeof wait1.responseTeamSeq).toBe('number')
      expect(wait1.targetTurnId).toBeTruthy()
      const evidence1 = db.findTeamResponseEvidenceForTurn({
        teamId: owner.id,
        teamSeq: post1Seq,
        targetBotId: cliSubId,
        targetTurnId: wait1.targetTurnId!,
      })
      expect(evidence1).toMatchObject({ outcome: 'replied', responseTeamSeq: wait1.responseTeamSeq })
      const cliRespTool1 = cliDetail1.transcript.items.find(
        (i) => i.kind === 'tool' && i.name === 'respond_to_team_message',
      )
      expect(cliRespTool1 && cliRespTool1.kind === 'tool' ? cliRespTool1.teamResponse : null).toMatchObject({
        responded: true,
        mode: 'replied',
        teamId: owner.id,
        teamSeq: post1Seq,
        responseTeamSeq: wait1.responseTeamSeq,
        turnId: wait1.targetTurnId,
      })

      // Verify reply event & lifecycle-only bot.turn.settled (zero private scratchpad leakage, zero duplicate leader settle wake!)
      const replyEv = db.getTeamEvent(owner.id, wait1.responseTeamSeq!)!
      expect(replyEv.type).toBe('message.posted')
      if (replyEv.type === 'message.posted') {
        expect(replyEv.payload.replyToSeq).toBe(post1Seq)
        expect(replyEv.payload.text).toContain('CLI_TEAM_REPLY_VERIFIED')
      }
      const chAfter1 = await mgr.api.getTeam(owner.id)
      const cliSettle1 = chAfter1.events.find(
        (e): e is Extract<typeof e, { type: 'bot.turn.settled' }> =>
          e.type === 'bot.turn.settled' && e.payload.botId === cliSubId,
      )!
      expect(cliSettle1.payload.responseOutcome).toBe('replied')
      expect(cliSettle1.payload.responseTeamSeq).toBe(wait1.responseTeamSeq)
      expect(cliSettle1.payload.summary).not.toContain('PRIVATE_CLI_')
      // Because CLI Worker woke Leader via message.posted, Leader must NOT receive a duplicate team-settle wake!
      expect(ownerSystemWakes).toHaveLength(0)

      // 2. Attach diagnostic CLI terminal and perform attached CLI `newConversation` reset (keepAttachedCliLive path),
      //    then send a second team post that closes with `{ noResponse: true }`:
      //    confirms activeTurnWokeOwner & pendingTeamResponseMeta were cleared and do not leak across reset!
      await fakeCli.setScript({
        conversationId: 'agy-team-v2-parity-2',
        defaultTurn: {
          mcpCalls: [
            {
              name: 'respond_to_team_message',
              args: { noResponse: true },
            },
          ],
          response: 'Closed silently after reset.',
        },
      })
      await mgr.api.attachCliTerminal(cliSubId, { cols: 100, rows: 30 })
      await mgr.api.newConversation(cliSubId)

      await mgr.api.prompt(owner.id, 'PING_CLI_2')
      await waitFor(
        async () => {
          const wait2 = post2Seq > 0 ? db.getWaitTaskByTeamEvent(owner.id, post2Seq, cliSubId) : null
          const cliDet = await mgr.api.open(cliSubId)
          return {
            done: Boolean(wait2?.status === 'completed' && ownerSystemWakes.length === 1),
            post2Seq,
            wait2Status: wait2?.status ?? null,
            cliBusy: cliDet.bot.busy,
            cliItems: cliDet.transcript.items.map((i) => ({ kind: i.kind, name: i.kind === 'tool' ? i.name : undefined, text: 'text' in i ? String(i.text).slice(0, 40) : undefined })),
            ownerSystemWakesLen: ownerSystemWakes.length,
            settledCount: db.listTeamEventsPage(owner.id, { limit: 20 }).events.filter((e) => e.type === 'bot.turn.settled').length,
          }
        },
        (v) => v.done,
        5_000,
      )

      const wait2 = db.getWaitTaskByTeamEvent(owner.id, post2Seq, cliSubId)!
      expect(wait2.status).toBe('completed')
      expect(wait2.outcome).toBe('no_response')
      expect(wait2.responseTeamSeq).toBeNull()
      // Verify persisted respond_to_team_message({ noResponse: true }) evidence on the post-reset turn!
      const evidence2 = db.findTeamResponseEvidenceForTurn({
        teamId: owner.id,
        teamSeq: post2Seq,
        targetBotId: cliSubId,
        targetTurnId: wait2.targetTurnId!,
      })
      expect(evidence2).toMatchObject({ outcome: 'no_response' })
      expect(ownerSystemWakes[0]).toContain('CLI Worker')
    },
    30_000,
  )
})
