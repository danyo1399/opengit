/**
 * Bot-to-bot communication platform: loop-prevention guards (hop depth cap,
 * directed-edge cycle detection, and rolling hourly per-bot call/token budgets)
 * and the `message_bot` tool registered under `BotToolRegistry`'s
 * `'communication'` category.
 */
import { randomUUID } from 'node:crypto'
import { toolSummary, type BotNotificationPushSummary, type MessageChainMeta } from '../shared/agentChat'
import {
  BOT_CHANNEL_EVENT_DEFAULT_MAX_CHARS,
  BOT_CHANNEL_EVENT_MAX_CHARS,
  BOT_CHANNEL_EVENT_TYPES,
  BOT_CHANNEL_READ_DEFAULT_LIMIT,
  BOT_CHANNEL_READ_MAX_LIMIT,
  BOT_CHANNEL_SEARCH_DEFAULT_LIMIT,
  BOT_CHANNEL_SEARCH_MAX_LIMIT,
  BOT_NOTIFICATION_MESSAGE_MAX_CHARS,
  BOT_NOTIFICATION_TITLE_MAX_CHARS,
  DEFAULT_BOT_BUDGET_WINDOW_MS,
  DEFAULT_BOT_CHANNEL_MAX_FANOUT,
  DEFAULT_BOT_HOURLY_CALL_BUDGET,
  DEFAULT_BOT_HOURLY_TOKEN_BUDGET,
  DEFAULT_BOT_MESSAGE_MAX_HOPS,
  formatBotNotificationPreview,
  formatChannelEventForReadTool,
  isValidBotChannelEventType,
  validateBotUserNotificationInput,
  validateChannelPostArgs,
  validateRespondToChannelArgs,
  type BotChannelAttachmentMeta,
  type BotChannelEvent,
  type BotChannelEventType,
  type BotChannelMention,
  type MentionCandidate,
} from '../shared/bots'
import { MAX_ATTACHMENTS } from './agentAttachments'
import type { BotToolRegistry, BotTool, BotToolContext } from './botToolRegistry'
import { redact } from './logFile'

export type BotCommunicationRefusalCode =
  | 'self_message'
  | 'depth_cap'
  | 'cycle_detected'
  | 'call_budget_exceeded'
  | 'token_budget_exceeded'
  | 'fanout_cap'

export interface BotCommunicationGuardConfig {
  /** Maximum hops allowed per bot-to-bot chain before refusing (defaults to 5; `0` = unlimited). */
  maxHops?: number
  /** Maximum outbound `message_bot` calls allowed per bot per rolling window (defaults to 30). */
  maxCallsPerHour?: number
  /** Maximum estimated tokens allowed for bot-to-bot activity per bot per rolling window (defaults to 100,000). */
  maxTokensPerHour?: number
  /** Maximum woken recipients allowed per single channel post (defaults to 10). */
  maxChannelFanout?: number
  /** Rolling budget window duration in milliseconds (defaults to 1 hour). */
  windowMs?: number
  /** Optional clock override for deterministic unit testing. */
  now?: () => number
}

export type BotCommunicationBatchEvaluation =
  | {
      allowed: true
      chainId: string | null
      hops: number | null
      nextChainsByTarget: Map<string, MessageChainMeta>
      remainingCalls: number
      remainingTokens: number
    }
  | {
      allowed: false
      code: BotCommunicationRefusalCode
      reason: string
    }

export interface BotCommunicationUsage {
  callsUsed: number
  tokensUsed: number
  maxCallsPerHour: number
  maxTokensPerHour: number
  remainingCalls: number
  remainingTokens: number
}

export type BotCommunicationEvaluation =
  | {
      allowed: true
      nextChain: MessageChainMeta
      remainingCalls: number
      remainingTokens: number
    }
  | {
      allowed: false
      code: BotCommunicationRefusalCode
      reason: string
    }

interface UsageEntry {
  at: number
  calls: number
  tokens: number
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  return fallback
}

function normalizeMaxHops(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value
  }
  return fallback
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }
  return fallback
}

/**
 * Enforces mandatory loop-prevention guards on bot-to-bot messaging:
 * 1. Rejects self-messages (`A -> A`).
 * 2. Stamps and enforces a configurable per-chain hop cap (default 5 hops; `0` = unlimited).
 * 3. Detects directed-edge cycles so `A -> B -> A -> B` and longer loops stop
 *    while allowing a single request-reply (`A -> B -> A`).
 * 4. Enforces rolling per-bot hourly call and token budgets.
 */
export class BotCommunicationGuard {
  private _maxHops: number
  readonly maxCallsPerHour: number
  readonly maxTokensPerHour: number
  readonly maxChannelFanout: number
  readonly windowMs: number
  private readonly now: () => number
  private readonly usageByBot = new Map<string, UsageEntry[]>()

  constructor(config: BotCommunicationGuardConfig = {}) {
    this._maxHops = normalizeMaxHops(config.maxHops, DEFAULT_BOT_MESSAGE_MAX_HOPS)
    this.maxCallsPerHour = normalizeNonNegativeInt(config.maxCallsPerHour, DEFAULT_BOT_HOURLY_CALL_BUDGET)
    this.maxTokensPerHour = normalizeNonNegativeInt(config.maxTokensPerHour, DEFAULT_BOT_HOURLY_TOKEN_BUDGET)
    this.maxChannelFanout = normalizeNonNegativeInt(config.maxChannelFanout, DEFAULT_BOT_CHANNEL_MAX_FANOUT)
    this.windowMs = normalizePositiveInt(config.windowMs, DEFAULT_BOT_BUDGET_WINDOW_MS)
    this.now = config.now ?? Date.now
  }

  /** Effective maximum chain hops (`0` = unlimited). */
  get maxHops(): number {
    return this._maxHops
  }

  /** Update the live chain hop limit without clearing rolling hourly usage counters (`0` = unlimited). */
  setMaxHops(maxHops: number | undefined): void {
    this._maxHops = normalizeMaxHops(maxHops, DEFAULT_BOT_MESSAGE_MAX_HOPS)
  }

  private pruneAndSum(botId: string, currentNow: number): { callsUsed: number; tokensUsed: number; entries: UsageEntry[] } {
    const cutoff = currentNow - this.windowMs
    const existing = this.usageByBot.get(botId) ?? []
    const active = existing.filter((entry) => entry.at > cutoff)
    if (active.length === 0) {
      this.usageByBot.delete(botId)
    } else if (active.length !== existing.length) {
      this.usageByBot.set(botId, active)
    }
    let callsUsed = 0
    let tokensUsed = 0
    for (const entry of active) {
      callsUsed += entry.calls
      tokensUsed += entry.tokens
    }
    return { callsUsed, tokensUsed, entries: active }
  }

  /** Read-only guard evaluation; never mutates the usage ledger. */
  evaluate(input: {
    senderBotId: string
    targetBotId: string
    activeChain?: MessageChainMeta | null
    estimatedTokens?: number
    originKind?: 'bot' | 'system'
    /** Also enforce the target bot's rolling hourly token budget (defaults true for `system` origin). */
    checkTargetBudget?: boolean
    /**
     * Allow repeated directed edges when directly continuing an explicit two-bot exchange
     * (`basePath[last - 1] === targetBotId`, e.g. `A -> B -> A -> B` task/question/answer/result),
     * bounded by `maxHops` and hourly budgets while still stopping multi-bot rings (`A -> B -> C -> A -> B`).
     * Defaults to `true` for direct `bot` origin and `false` for `system` origin (pass `false` for channel turns).
     */
    allowDirectContinuation?: boolean
  }): BotCommunicationEvaluation {
    const senderBotId = input.senderBotId.trim()
    const targetBotId = input.targetBotId.trim()
    const prefix = input.originKind === 'system' ? 'System notification refused' : 'Bot-to-bot message refused'
    const checkTargetBudget = input.checkTargetBudget ?? input.originKind === 'system'
    const allowDirectContinuation = input.allowDirectContinuation ?? input.originKind !== 'system'

    if (!senderBotId || !targetBotId) {
      return {
        allowed: false,
        code: 'self_message',
        reason: `${prefix}: both sender and target bot IDs are required.`,
      }
    }
    if (senderBotId === targetBotId) {
      return {
        allowed: false,
        code: 'self_message',
        reason: `${prefix}: a bot cannot send a message to itself.`,
      }
    }

    const activeChain = input.activeChain ?? null
    let chainId: string
    let basePath: string[]
    let nextHops: number
    if (activeChain) {
      chainId = activeChain.chainId
      basePath =
        activeChain.path.length > 0 && activeChain.path[activeChain.path.length - 1] === senderBotId
          ? [...activeChain.path]
          : [...activeChain.path, senderBotId]
      nextHops = activeChain.hops + 1
    } else {
      chainId = randomUUID()
      basePath = [senderBotId]
      nextHops = 1
    }
    const nextPath = [...basePath, targetBotId]

    if (this._maxHops > 0 && nextHops > this._maxHops) {
      return {
        allowed: false,
        code: 'depth_cap',
        reason: `${prefix}: maximum chain depth of ${this._maxHops} ${this._maxHops === 1 ? 'hop' : 'hops'} reached.`,
      }
    }

    // Refuse repeated directed edges when they form a cycle.
    // For explicit direct bot exchanges (`allowDirectContinuation`), allow direct back-and-forth
    // continuations (`basePath[basePath.length - 2] === targetBotId`, e.g. A->B->A->B task/question/answer/result)
    // within `maxHops` and hourly budgets, while still stopping multi-bot forwarding rings (A->B->C->A->B).
    const isDirectBackAndForth =
      allowDirectContinuation && basePath.length >= 2 && basePath[basePath.length - 2] === targetBotId
    if (!isDirectBackAndForth) {
      for (let i = 0; i < basePath.length - 1; i++) {
        if (basePath[i] === senderBotId && basePath[i + 1] === targetBotId) {
          return {
            allowed: false,
            code: 'cycle_detected',
            reason: `${prefix}: cycle detected (${senderBotId} -> ${targetBotId} already occurred in chain ${chainId}).`,
          }
        }
      }
    }

    const requestedTokens = Math.max(0, Math.floor(input.estimatedTokens ?? 0))
    const currentNow = this.now()
    const { callsUsed, tokensUsed } = this.pruneAndSum(senderBotId, currentNow)

    if (this.maxCallsPerHour <= 0 || callsUsed >= this.maxCallsPerHour) {
      return {
        allowed: false,
        code: 'call_budget_exceeded',
        reason: `${prefix}: hourly message call budget spent (${callsUsed}/${this.maxCallsPerHour}).`,
      }
    }

    if (this.maxTokensPerHour <= 0 || tokensUsed >= this.maxTokensPerHour || tokensUsed + requestedTokens > this.maxTokensPerHour) {
      return {
        allowed: false,
        code: 'token_budget_exceeded',
        reason: `${prefix}: hourly token budget spent (${tokensUsed}/${this.maxTokensPerHour}).`,
      }
    }

    if (checkTargetBudget) {
      const targetUsage = this.pruneAndSum(targetBotId, currentNow)
      if (
        this.maxTokensPerHour <= 0 ||
        targetUsage.tokensUsed >= this.maxTokensPerHour ||
        targetUsage.tokensUsed + requestedTokens > this.maxTokensPerHour
      ) {
        return {
          allowed: false,
          code: 'token_budget_exceeded',
          reason: `${prefix}: target bot hourly token budget spent (${targetUsage.tokensUsed}/${this.maxTokensPerHour}).`,
        }
      }
    }

    return {
      allowed: true,
      nextChain: { chainId, hops: nextHops, path: nextPath },
      remainingCalls: Math.max(0, this.maxCallsPerHour - callsUsed),
      remainingTokens: Math.max(0, this.maxTokensPerHour - tokensUsed),
    }
  }

  /** Evaluate guards and atomically record one outbound call + estimated tokens when allowed. */
  checkAndRecordCall(input: {
    senderBotId: string
    targetBotId: string
    activeChain?: MessageChainMeta | null
    estimatedTokens?: number
    originKind?: 'bot' | 'system'
    checkTargetBudget?: boolean
    allowDirectContinuation?: boolean
  }): BotCommunicationEvaluation {
    const decision = this.evaluate(input)
    if (!decision.allowed) return decision

    const currentNow = this.now()
    const requestedTokens = Math.max(0, Math.floor(input.estimatedTokens ?? 0))
    const { entries } = this.pruneAndSum(input.senderBotId, currentNow)
    entries.push({ at: currentNow, calls: 1, tokens: requestedTokens })
    this.usageByBot.set(input.senderBotId, entries)

    return {
      ...decision,
      remainingCalls: Math.max(0, decision.remainingCalls - 1),
      remainingTokens: Math.max(0, decision.remainingTokens - requestedTokens),
    }
  }

  /**
   * Read-only multi-recipient guard evaluation for channel fan-out posts; never mutates the usage ledger.
   * Evaluates fan-out cap, per-recipient hop depth & cycle checks (`allowDirectContinuation: true` by default),
   * and aggregate sender call (N recipients) + token (N × estimatedTokensPerTarget) budgets atomically.
   */
  evaluateBatch(input: {
    senderBotId: string
    targetBotIds: readonly string[]
    activeChain?: MessageChainMeta | null
    estimatedTokensPerTarget?: number
    originKind?: 'bot' | 'system'
    checkTargetBudget?: boolean
    allowDirectContinuation?: boolean
    maxFanout?: number
  }): BotCommunicationBatchEvaluation {
    const senderBotId = input.senderBotId.trim()
    const prefix = input.originKind === 'system' ? 'System notification refused' : 'Channel message refused'
    const currentNow = this.now()
    const { callsUsed, tokensUsed } = this.pruneAndSum(senderBotId, currentNow)
    const remainingCalls = Math.max(0, this.maxCallsPerHour - callsUsed)
    const remainingTokens = Math.max(0, this.maxTokensPerHour - tokensUsed)

    if (!senderBotId) {
      return {
        allowed: false,
        code: 'self_message',
        reason: `${prefix}: sender bot ID is required.`,
      }
    }

    const targets = input.targetBotIds.map((id) => id.trim()).filter(Boolean)
    if (targets.length === 0) {
      return {
        allowed: true,
        chainId: null,
        hops: null,
        nextChainsByTarget: new Map(),
        remainingCalls,
        remainingTokens,
      }
    }

    const effectiveMaxFanout =
      input.maxFanout !== undefined
        ? normalizeNonNegativeInt(input.maxFanout, this.maxChannelFanout)
        : this.maxChannelFanout
    if (targets.length > effectiveMaxFanout) {
      return {
        allowed: false,
        code: 'fanout_cap',
        reason: `${prefix}: fan-out limit exceeded (${targets.length} woken recipients; maximum is ${effectiveMaxFanout} per post).`,
      }
    }

    const allowDirectContinuation = input.allowDirectContinuation ?? input.originKind !== 'system'
    const checkTargetBudget = input.checkTargetBudget ?? input.originKind === 'system'
    const perTargetTokens = Math.max(0, Math.floor(input.estimatedTokensPerTarget ?? 0))

    const activeChain = input.activeChain ?? null
    let sharedChainId: string
    let basePath: string[]
    let nextHops: number
    if (activeChain) {
      sharedChainId = activeChain.chainId
      basePath =
        activeChain.path.length > 0 && activeChain.path[activeChain.path.length - 1] === senderBotId
          ? [...activeChain.path]
          : [...activeChain.path, senderBotId]
      nextHops = activeChain.hops + 1
    } else {
      sharedChainId = randomUUID()
      basePath = [senderBotId]
      nextHops = 1
    }

    if (this._maxHops > 0 && nextHops > this._maxHops) {
      return {
        allowed: false,
        code: 'depth_cap',
        reason: `${prefix}: maximum chain depth of ${this._maxHops} ${this._maxHops === 1 ? 'hop' : 'hops'} reached.`,
      }
    }

    const nextChainsByTarget = new Map<string, MessageChainMeta>()
    for (const targetBotId of targets) {
      if (targetBotId === senderBotId) {
        return {
          allowed: false,
          code: 'self_message',
          reason: `${prefix}: a bot cannot send a message to itself.`,
        }
      }

      const isDirectBackAndForth =
        allowDirectContinuation && basePath.length >= 2 && basePath[basePath.length - 2] === targetBotId
      if (!isDirectBackAndForth) {
        for (let i = 0; i < basePath.length - 1; i++) {
          if (basePath[i] === senderBotId && basePath[i + 1] === targetBotId) {
            return {
              allowed: false,
              code: 'cycle_detected',
              reason: `${prefix}: cycle detected (${senderBotId} -> ${targetBotId} already occurred in chain ${sharedChainId}).`,
            }
          }
        }
      }

      if (checkTargetBudget) {
        const targetUsage = this.pruneAndSum(targetBotId, currentNow)
        if (
          this.maxTokensPerHour <= 0 ||
          targetUsage.tokensUsed >= this.maxTokensPerHour ||
          targetUsage.tokensUsed + perTargetTokens > this.maxTokensPerHour
        ) {
          return {
            allowed: false,
            code: 'token_budget_exceeded',
            reason: `${prefix}: target bot hourly token budget spent (${targetUsage.tokensUsed}/${this.maxTokensPerHour}).`,
          }
        }
      }

      nextChainsByTarget.set(targetBotId, {
        chainId: sharedChainId,
        hops: nextHops,
        path: [...basePath, targetBotId],
      })
    }

    const totalCalls = targets.length
    const totalTokens = targets.length * perTargetTokens

    if (this.maxCallsPerHour <= 0 || callsUsed + totalCalls > this.maxCallsPerHour) {
      return {
        allowed: false,
        code: 'call_budget_exceeded',
        reason: `${prefix}: hourly message call budget insufficient for ${totalCalls} woken ${totalCalls === 1 ? 'recipient' : 'recipients'} (${callsUsed}/${this.maxCallsPerHour} used).`,
      }
    }

    if (
      this.maxTokensPerHour <= 0 ||
      tokensUsed >= this.maxTokensPerHour ||
      tokensUsed + totalTokens > this.maxTokensPerHour
    ) {
      return {
        allowed: false,
        code: 'token_budget_exceeded',
        reason: `${prefix}: hourly token budget insufficient for ${totalCalls} woken ${totalCalls === 1 ? 'recipient' : 'recipients'} (${tokensUsed}/${this.maxTokensPerHour} used, needs ${totalTokens}).`,
      }
    }

    return {
      allowed: true,
      chainId: sharedChainId,
      hops: nextHops,
      nextChainsByTarget,
      remainingCalls,
      remainingTokens,
    }
  }

  /**
   * Evaluate multi-recipient guards and atomically record aggregate N calls + N × estimated tokens
   * when allowed (0 debits when `targetBotIds` is empty or any recipient is refused).
   */
  checkAndRecordBatchCall(input: {
    senderBotId: string
    targetBotIds: readonly string[]
    activeChain?: MessageChainMeta | null
    estimatedTokensPerTarget?: number
    originKind?: 'bot' | 'system'
    checkTargetBudget?: boolean
    allowDirectContinuation?: boolean
    maxFanout?: number
  }): BotCommunicationBatchEvaluation {
    const decision = this.evaluateBatch(input)
    if (!decision.allowed) return decision

    const targets = input.targetBotIds.map((id) => id.trim()).filter(Boolean)
    if (targets.length === 0) return decision

    const currentNow = this.now()
    const totalCalls = targets.length
    const totalTokens = targets.length * Math.max(0, Math.floor(input.estimatedTokensPerTarget ?? 0))
    const { entries } = this.pruneAndSum(input.senderBotId.trim(), currentNow)
    entries.push({ at: currentNow, calls: totalCalls, tokens: totalTokens })
    this.usageByBot.set(input.senderBotId.trim(), entries)

    return {
      ...decision,
      remainingCalls: Math.max(0, decision.remainingCalls - totalCalls),
      remainingTokens: Math.max(0, decision.remainingTokens - totalTokens),
    }
  }

  /** Read-only guard evaluation for a direct system-origin inbound message (no sender bot). */
  evaluateSystemInbound(input: {
    targetBotId: string
    activeChain?: MessageChainMeta | null
    estimatedTokens?: number
  }): BotCommunicationEvaluation {
    const targetBotId = input.targetBotId.trim()
    const prefix = 'System message refused'
    if (!targetBotId) {
      return {
        allowed: false,
        code: 'self_message',
        reason: `${prefix}: target bot ID is required.`,
      }
    }

    const activeChain = input.activeChain ?? null
    const chainId = activeChain ? activeChain.chainId : randomUUID()
    const nextHops = activeChain ? activeChain.hops + 1 : 1
    const nextPath = activeChain ? [...activeChain.path, targetBotId] : ['system', targetBotId]

    if (this._maxHops > 0 && nextHops > this._maxHops) {
      return {
        allowed: false,
        code: 'depth_cap',
        reason: `${prefix}: maximum chain depth of ${this._maxHops} ${this._maxHops === 1 ? 'hop' : 'hops'} reached.`,
      }
    }

    const requestedTokens = Math.max(0, Math.floor(input.estimatedTokens ?? 0))
    const { callsUsed, tokensUsed } = this.pruneAndSum(targetBotId, this.now())

    if (this.maxCallsPerHour <= 0 || callsUsed >= this.maxCallsPerHour) {
      return {
        allowed: false,
        code: 'call_budget_exceeded',
        reason: `${prefix}: hourly message call budget spent (${callsUsed}/${this.maxCallsPerHour}).`,
      }
    }

    if (this.maxTokensPerHour <= 0 || tokensUsed >= this.maxTokensPerHour || tokensUsed + requestedTokens > this.maxTokensPerHour) {
      return {
        allowed: false,
        code: 'token_budget_exceeded',
        reason: `${prefix}: hourly token budget spent (${tokensUsed}/${this.maxTokensPerHour}).`,
      }
    }

    return {
      allowed: true,
      nextChain: { chainId, hops: nextHops, path: nextPath },
      remainingCalls: Math.max(0, this.maxCallsPerHour - callsUsed),
      remainingTokens: Math.max(0, this.maxTokensPerHour - tokensUsed),
    }
  }

  /** Evaluate guards and atomically record one direct system-origin inbound message on `targetBotId`. */
  checkAndRecordSystemInbound(input: {
    targetBotId: string
    activeChain?: MessageChainMeta | null
    estimatedTokens?: number
  }): BotCommunicationEvaluation {
    const decision = this.evaluateSystemInbound(input)
    if (!decision.allowed) return decision

    const currentNow = this.now()
    const requestedTokens = Math.max(0, Math.floor(input.estimatedTokens ?? 0))
    const { entries } = this.pruneAndSum(input.targetBotId.trim(), currentNow)
    entries.push({ at: currentNow, calls: 1, tokens: requestedTokens })
    this.usageByBot.set(input.targetBotId.trim(), entries)

    return {
      ...decision,
      remainingCalls: Math.max(0, decision.remainingCalls - 1),
      remainingTokens: Math.max(0, decision.remainingTokens - requestedTokens),
    }
  }

  /** Record tokens consumed by a bot while handling a bot-origin turn. */
  recordTurnTokens(botId: string, tokens: number): void {
    const amount = Math.max(0, Math.floor(tokens))
    if (!botId || amount <= 0) return
    const currentNow = this.now()
    const { entries } = this.pruneAndSum(botId, currentNow)
    entries.push({ at: currentNow, calls: 0, tokens: amount })
    this.usageByBot.set(botId, entries)
  }

  /** Current rolling-window usage snapshot for `botId`. */
  getUsage(botId: string): BotCommunicationUsage {
    const { callsUsed, tokensUsed } = this.pruneAndSum(botId, this.now())
    return {
      callsUsed,
      tokensUsed,
      maxCallsPerHour: this.maxCallsPerHour,
      maxTokensPerHour: this.maxTokensPerHour,
      remainingCalls: Math.max(0, this.maxCallsPerHour - callsUsed),
      remainingTokens: Math.max(0, this.maxTokensPerHour - tokensUsed),
    }
  }

  /** Clear recorded usage for one bot or all bots. */
  reset(botId?: string): void {
    if (botId !== undefined) {
      this.usageByBot.delete(botId)
      return
    }
    this.usageByBot.clear()
  }
}

export type DispatchBotMessageResult =
  | {
      ok: true
      targetBotId: string
      targetBotName: string
      chain: MessageChainMeta
      queued: boolean
      messageId?: string
      outgoingMessageId?: string
      channelId?: string
      channelSeq?: number
      mentions?: BotChannelMention[]
      attachmentCount?: number
      attachmentNames?: string[]
      quotedMessageId?: number
    }
  | {
      ok: false
      code:
        | BotCommunicationRefusalCode
        | 'not_found'
        | 'invalid_args'
        | 'no_model'
        | 'access_denied'
        | 'unknown_mention'
        | 'ambiguous_mention'
        | 'multiple_recipients'
      reason: string
      candidates?: MentionCandidate[]
    }

export interface ChannelDeliveryRecord {
  targetBotId: string
  targetBotName: string
  queued: boolean
  chain: MessageChainMeta
  messageId?: string
  waitTaskId?: string
}

export type PostChannelMessageResult =
  | {
      ok: true
      channelId: string
      channelSeq: number
      mentions: BotChannelMention[]
      replyToSeq?: number
      replyToAuthorBotId?: string
      replyToAuthorName?: string
      deliveries: ChannelDeliveryRecord[]
      attachmentCount?: number
      attachmentNames?: string[]
      partialErrors?: Array<{ targetBotId: string; targetBotName: string; reason: string }>
    }
  | {
      ok: false
      code:
        | BotCommunicationRefusalCode
        | 'not_found'
        | 'invalid_args'
        | 'no_model'
        | 'access_denied'
        | 'unknown_mention'
        | 'ambiguous_mention'
        | 'degraded'
      reason: string
      candidates?: MentionCandidate[]
    }

export type RespondToChannelMessageResult =
  | {
      ok: true
      mode: 'replied'
      channelId: string
      triggerChannelSeq: number
      responseChannelSeq: number
      mentions: BotChannelMention[]
      deliveries: ChannelDeliveryRecord[]
      attachmentCount?: number
      attachmentNames?: string[]
      partialErrors?: Array<{ targetBotId: string; targetBotName: string; reason: string }>
      turnId?: string
    }
  | {
      ok: true
      mode: 'no_response'
      channelId: string
      triggerChannelSeq: number
      senderBotId: string
      senderBotName?: string
      turnId?: string
    }
  | {
      ok: false
      code:
        | BotCommunicationRefusalCode
        | 'no_obligation'
        | 'already_responded'
        | 'not_found'
        | 'invalid_args'
        | 'no_model'
        | 'access_denied'
        | 'unknown_mention'
        | 'ambiguous_mention'
        | 'degraded'
      reason: string
      candidates?: MentionCandidate[]
    }

export type ReadChannelToolEvent = BotChannelEvent & {
  actorName: string
  summary: string
  rendered: string
  projectedText?: string
  replyToAuthorName?: string
  truncated?: boolean
  totalChars?: number
  nextOffset?: number | null
}

export type ReadChannelToolResult =
  | {
      ok: true
      channelId: string
      events: ReadChannelToolEvent[]
      previousHighWaterMark: number
      highWaterMark: number
      latestSeq: number
      hasMore: boolean
    }
  | {
      ok: false
      code: 'not_found' | 'invalid_args' | 'degraded'
      reason: string
    }

export type GetChannelEventToolResult =
  | {
      ok: true
      channelId: string
      seq: number
      type: BotChannelEventType
      at: number
      actorBotId: string
      actorName: string
      event: BotChannelEvent
      rendered: string
      content: string
      offset: number
      maxChars: number
      totalChars: number
      returnedChars: number
      truncated: boolean
      hasMore: boolean
      nextOffset: number | null
      mentions?: Array<BotChannelMention & { displayName: string }>
      replyToSeq?: number
      replyToAuthorBotId?: string
      replyToAuthorName?: string
      replyToPreview?: string
      attachments?: BotChannelAttachmentMeta[]
    }
  | {
      ok: false
      code: 'not_found' | 'invalid_args' | 'degraded'
      reason: string
    }

export interface SearchChannelToolHit {
  seq: number
  type: BotChannelEventType
  at: number
  actorBotId: string
  actorName: string
  rank: number | null
  excerpt: string
  summary: string
  replyToSeq?: number
  replyToAuthorBotId?: string
  replyToAuthorName?: string
  mentions?: Array<BotChannelMention & { displayName: string }>
  attachments?: BotChannelAttachmentMeta[]
  event: BotChannelEvent
}

export type SearchChannelToolResult =
  | {
      ok: true
      channelId: string
      hits: SearchChannelToolHit[]
      totalReturned: number
    }
  | {
      ok: false
      code: 'not_found' | 'invalid_args' | 'degraded'
      reason: string
    }

export type DeliverUserNotificationResult =
  | {
      ok: true
      notificationId: string
      botId: string
      botName: string
      messageId?: string
      at: number
      pushRequested?: boolean
      pushSummary?: BotNotificationPushSummary
    }
  | {
      ok: false
      code: 'not_found' | 'invalid_args' | 'degraded' | 'failed'
      reason: string
    }

export type RespondToMessageResult =
  | {
      ok: true
      mode: 'replied'
      targetBotId: string
      targetBotName: string
      chain: MessageChainMeta
      queued: boolean
      messageId?: string
      outgoingMessageId?: string
      attachmentCount?: number
      attachmentNames?: string[]
      quotedMessageId?: number
    }
  | {
      ok: true
      mode: 'no_response'
      senderBotId: string
      senderBotName?: string
    }
  | {
      ok: false
      code:
        | BotCommunicationRefusalCode
        | 'no_obligation'
        | 'already_responded'
        | 'not_found'
        | 'invalid_args'
        | 'no_model'
        | 'access_denied'
      reason: string
    }

export interface CreateCommunicationBotToolsOptions {
  dispatchMessage: (input: {
    senderBotId: string
    targetBotId: string
    text: string
    attachments?: readonly unknown[]
    quotedMessageId?: number
    toolCallId?: string
  }) => Promise<DispatchBotMessageResult>
  respondToMessage?: (input: {
    responderBotId: string
    noResponse?: boolean
    text?: string
    attachments?: readonly unknown[]
    quotedMessageId?: number
    toolCallId?: string
  }) => Promise<RespondToMessageResult>
  postChannelMessage?: (input: {
    senderBotId: string
    text: string
    attachments?: readonly unknown[]
    replyToSeq?: number
  }) => Promise<PostChannelMessageResult>
  respondToChannelMessage?: (input: {
    responderBotId: string
    noResponse?: boolean
    text?: string
    attachments?: readonly unknown[]
    toolCallId?: string
  }) => Promise<RespondToChannelMessageResult>
  readChannel?: (input: {
    botId: string
    limit?: number
  }) => Promise<ReadChannelToolResult>
  getChannelEvent?: (input: {
    botId: string
    seq: number
    offset?: number
    maxChars?: number
  }) => Promise<GetChannelEventToolResult>
  searchChannel?: (input: {
    botId: string
    query?: string
    types?: readonly BotChannelEventType[]
    actor?: string
    mention?: string
    replyToSeq?: number
    afterSeq?: number
    beforeSeq?: number
    limit?: number
  }) => Promise<SearchChannelToolResult>
  notifyUser?: (input: {
    botId: string
    title?: string
    message: string
    push?: boolean
  }) => Promise<DeliverUserNotificationResult>
}

export const BOT_COMMUNICATION_TOOL_NAMES: readonly string[] = [
  'message_bot',
  'respond_to_message',
  'post_channel_message',
  'respond_to_channel_message',
  'read_channel',
  'get_channel_event',
  'search_channel',
  'notify_user',
]

const ATTACHMENT_ITEMS_SCHEMA = {
  type: 'object',
  properties: {
    attachmentId: {
      type: 'string',
      description: 'UUID of an existing attachment in the sender bot’s store.',
    },
    path: {
      type: 'string',
      description: 'Absolute or sender-home-relative path to a local file.',
    },
    name: {
      type: 'string',
      description: 'Optional display filename override for the recipient message.',
    },
    store: {
      type: 'boolean',
      description:
        'True (default) copies into the recipient bot’s durable Attachments store (deduped); false delivers a path-only reference without adding a recipient list row.',
    },
  },
  additionalProperties: false,
} as const

/** Build the `message_bot` tool registered under category `'communication'` (direct parent/sub-bot and top-level peer messaging). */
export function createMessageBotTool(options: CreateCommunicationBotToolsOptions): BotTool {
  return {
    name: 'message_bot',
    label: 'Message bot',
    category: 'communication',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet:
      'Send a direct asynchronous request requiring a reply (with optional quotedMessageId) to a permitted bot by @handle or botId (top-level: direct sub-bots or top-level peers; sub-bot: channel owner or top-level peers)',
    description:
      'Initiate a new direct, asynchronous bot-to-bot request (and optionally 1–20 file attachments and/or an optional quotedMessageId) to a permitted bot and wake it to run headless. Target via `botId` using `@<id>` (stable, rename-proof), `@<name-slug>` (dynamic from current display name, e.g. `@software-architect`), or a bare ID/slug. Direct messages are private and never appended to any channel stream. Permissions: top-level bots may message their direct sub-bots or other top-level peer bots; sub-bots may message their channel owner or any top-level peer bot (sibling sub-bots are rejected with a post_channel_message hint; foreign sub-bots are private and invisible). Use post_channel_message for shared channel collaboration. Use list_bots (scope: "channel", "peers", or "all", with optional search and section filters) to discover permitted bot handles (and look up a stable `@<id>` if a name handle was renamed, shadowed, or ambiguous) and get_bot(botId) to inspect a visible bot’s full public profile and status before contacting it. message_bot starts a direct REQUEST that creates a required response obligation on the recipient and a direct_wait task for you — use it for new tasks, alerts, or follow-ups that require a guaranteed answer. To answer or optionally continue an active direct bot message you received (including replying back to a foreign sub-bot that messaged a top-level bot), use respond_to_message instead (which delivers a reply needing no acknowledgement). Recipients of message_bot respond explicitly via respond_to_message (or close with noResponse: true) — there are no automatic replies or settle notifications for direct messages. Optional quotedMessageId must be a positive integer referencing an earlier quotable message in YOUR OWN transcript (never a target-bot or cross-bot ID); get IDs from the message #<id> shown on an incoming bot message header or via bot_search_history. Use quotedMessageId only when quoting a specific excerpt adds needed context (avoid quoting entire messages unnecessarily) — quoting is context/metadata only and does not alter delivery, routing, guards, or budgets. Guarded by a profile-configurable hop limit (default 5; 0 = unlimited), cycle detection, and an hourly per-bot budget.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'Target bot handle or ID (`@<id>`, `@<name-slug>`, bare ID, or bare slug; for top-level bots: a direct sub-bot or another top-level peer; for sub-bots: channel owner or any top-level peer bot).',
        },
        text: {
          type: 'string',
          description:
            'The message text to send (may be empty only when attachments are provided).',
        },
        quotedMessageId: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional positive integer message ID from your own transcript (not the target bot’s transcript) to attach as a server-built quoted excerpt. Find IDs via the current inbound message #<id> header or bot_search_history. Context/metadata only; does not change delivery or routing.',
        },
        attachments: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ATTACHMENTS,
          description:
            'Optional 1–20 attachments resolved on the recipient side (each with attachmentId XOR path, optional name, and store default true).',
          items: ATTACHMENT_ITEMS_SCHEMA,
        },
      },
      required: ['botId', 'text'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('message_bot', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { delivered: false, aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const rawBotId = typeof params.botId === 'string' ? params.botId.trim() : ''
      const rawMention = typeof params.mention === 'string' ? params.mention.trim() : ''
      const text = typeof params.text === 'string' ? params.text.trim() : ''
      const hasAttachmentsParam = params.attachments !== undefined
      if (hasAttachmentsParam && !Array.isArray(params.attachments)) {
        return {
          text: 'Invalid attachments parameter: expected an array of attachment objects.',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }
      const attachments = Array.isArray(params.attachments) ? params.attachments : undefined
      if (hasAttachmentsParam && attachments && attachments.length === 0) {
        return {
          text: 'Provide at least one attachment when passing the attachments array, or omit it.',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }
      if (rawMention) {
        return {
          text: 'message_bot does not accept a "mention" parameter; pass "botId" with @<id>, @<name-slug>, or a bare ID/slug (or use post_channel_message for channel mentions).',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }
      if (!rawBotId) {
        return {
          text: 'Provide a non-empty target botId or @handle.',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }
      if (!text && (!attachments || attachments.length === 0)) {
        return {
          text: 'Provide non-empty message text (or attachments).',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }
      let quotedMessageId: number | undefined
      if (params.quotedMessageId !== undefined) {
        if (
          typeof params.quotedMessageId !== 'number' ||
          !Number.isSafeInteger(params.quotedMessageId) ||
          params.quotedMessageId <= 0
        ) {
          return {
            text: 'Invalid quotedMessageId: provide a positive integer message ID from your own transcript.',
            details: { delivered: false, code: 'invalid_args' },
            isError: true,
          }
        }
        quotedMessageId = params.quotedMessageId
      }

      const result = await options.dispatchMessage({
        senderBotId: ctx.botId,
        targetBotId: rawBotId,
        text,
        ...(attachments?.length ? { attachments } : {}),
        ...(quotedMessageId !== undefined ? { quotedMessageId } : {}),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
      })

      if (!result.ok) {
        return {
          text: result.reason,
          details: {
            delivered: false,
            code: result.code,
            reason: result.reason,
            ...(result.candidates ? { candidates: result.candidates } : {}),
          },
          isError: true,
        }
      }

      const deliveryMode = result.queued ? 'queued behind its active run' : 'delivered and woke the target bot'
      const attNote =
        result.attachmentCount && result.attachmentCount > 0
          ? ` with ${result.attachmentCount} ${result.attachmentCount === 1 ? 'attachment' : 'attachments'}`
          : ''
      const quoteNote = result.quotedMessageId !== undefined ? ` (quoting #${result.quotedMessageId})` : ''
      return {
        text: `Message${attNote}${quoteNote} ${deliveryMode} for "${result.targetBotName}" (${result.targetBotId}, hop ${result.chain.hops}, chain ${result.chain.chainId}).`,
        details: {
          delivered: true,
          targetBotId: result.targetBotId,
          targetBotName: result.targetBotName,
          chain: result.chain,
          queued: result.queued,
          ...(result.messageId ? { messageId: result.messageId } : {}),
          ...(result.outgoingMessageId ? { outgoingMessageId: result.outgoingMessageId } : {}),
          ...(result.quotedMessageId !== undefined ? { quotedMessageId: result.quotedMessageId } : {}),
          ...(result.attachmentCount !== undefined ? { attachmentCount: result.attachmentCount } : {}),
          ...(result.attachmentNames ? { attachmentNames: result.attachmentNames } : {}),
        },
      }
    },
  }
}

/** Build the `respond_to_message` tool registered under category `'communication'` (explicit reply or `noResponse: true` for active direct bot-origin messages). */
export function createRespondToMessageTool(options: {
  respondToMessage: NonNullable<CreateCommunicationBotToolsOptions['respondToMessage']>
}): BotTool {
  return {
    name: 'respond_to_message',
    label: 'Respond to message',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Reply to the active direct bot message (delivers an optional reply needing no acknowledgement) or close silently with noResponse: true',
    description:
      'Reply tool for an active direct bot-to-bot message turn. When triggered by a direct request (message_bot), you MUST call respond_to_message before settling — plain assistant text in your own transcript is NOT delivered back and does NOT satisfy the obligation. When triggered by a direct reply (respond_to_message), calling respond_to_message is OPTIONAL: no acknowledgement is required, so finish normally with plain assistant text unless you need to answer, clarify, or continue (do NOT send courtesy acknowledgements like "thanks" or "got it"). Automatically targets the sender of the current direct message (including replying back to another team’s sub-bot that directly messaged a top-level bot) — does not accept botId and never posts to a channel. Call with EITHER a reply payload (text, optional 1–20 attachments, optional quotedMessageId referencing an earlier quotable message in your own transcript) OR { noResponse: true } to explicitly close without sending a message. Sending a reply delivers a direct reply with structured reply correlation and optional response context (no reminder enforcement and no reciprocal direct_wait task); if you need a guaranteed answer to a new request or follow-up, use message_bot to a permitted bot instead. Reply correlation is automatic and independent of quotedMessageId — use quotedMessageId only when quoting a specific excerpt adds needed context rather than automatically quoting the entire incoming request. Returns an error if called when no direct bot message context is active (such as user prompts, channel mentions, or routine/system wakes) or after already responding on this turn.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'Direct reply text to deliver back to the sender of the active direct message (omit when noResponse is true).',
        },
        quotedMessageId: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional positive integer message ID from your own transcript (e.g. the inbound message #<id> header) to attach as a server-built quoted excerpt only when quoting a specific excerpt is needed (omit when noResponse is true; reply correlation is tracked automatically).',
        },
        attachments: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ATTACHMENTS,
          description:
            'Optional 1–20 attachments resolved on the recipient side (each with attachmentId XOR path, optional name, and store default true; omit when noResponse is true).',
          items: ATTACHMENT_ITEMS_SCHEMA,
        },
        noResponse: {
          type: 'boolean',
          description:
            'Set to true to explicitly close the pending direct-message response obligation without sending a reply or posting to any channel. Mutually exclusive with text, attachments, and quotedMessageId.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('respond_to_message', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { responded: false, aborted: true }, isError: true }
      }
      const params = asRecord(args)
      if (params.botId !== undefined) {
        return {
          text: 'respond_to_message automatically targets the sender of the current direct message and does not accept botId. Use message_bot to start a new direct message to another bot.',
          details: { responded: false, code: 'invalid_args' },
          isError: true,
        }
      }
      if (params.noResponse !== undefined && typeof params.noResponse !== 'boolean') {
        return {
          text: 'Invalid noResponse parameter: expected a boolean.',
          details: { responded: false, code: 'invalid_args' },
          isError: true,
        }
      }
      const noResponse = params.noResponse === true
      const rawText = params.text
      if (rawText !== undefined && typeof rawText !== 'string') {
        return {
          text: 'Invalid text parameter: expected a string.',
          details: { responded: false, code: 'invalid_args' },
          isError: true,
        }
      }
      const text = typeof rawText === 'string' ? rawText.trim() : ''
      const hasAttachmentsParam = params.attachments !== undefined
      if (hasAttachmentsParam && !Array.isArray(params.attachments)) {
        return {
          text: 'Invalid attachments parameter: expected an array of attachment objects.',
          details: { responded: false, code: 'invalid_args' },
          isError: true,
        }
      }
      const attachments = Array.isArray(params.attachments) ? params.attachments : undefined
      if (hasAttachmentsParam && attachments && attachments.length === 0) {
        return {
          text: 'Provide at least one attachment when passing the attachments array, or omit it.',
          details: { responded: false, code: 'invalid_args' },
          isError: true,
        }
      }
      let quotedMessageId: number | undefined
      if (params.quotedMessageId !== undefined) {
        if (
          typeof params.quotedMessageId !== 'number' ||
          !Number.isSafeInteger(params.quotedMessageId) ||
          params.quotedMessageId <= 0
        ) {
          return {
            text: 'Invalid quotedMessageId: provide a positive integer message ID from your own transcript.',
            details: { responded: false, code: 'invalid_args' },
            isError: true,
          }
        }
        quotedMessageId = params.quotedMessageId
      }

      if (noResponse) {
        if (text || (attachments && attachments.length > 0) || quotedMessageId !== undefined) {
          return {
            text: 'Provide either noResponse: true OR a response payload (text/attachments/quotedMessageId), not both.',
            details: { responded: false, code: 'invalid_args' },
            isError: true,
          }
        }
      } else if (!text && (!attachments || attachments.length === 0)) {
        return {
          text: 'Provide non-empty response text (or attachments), or set noResponse: true to close without replying.',
          details: { responded: false, code: 'invalid_args' },
          isError: true,
        }
      }

      const result = await options.respondToMessage({
        responderBotId: ctx.botId,
        noResponse,
        ...(text ? { text } : {}),
        ...(attachments?.length ? { attachments } : {}),
        ...(quotedMessageId !== undefined ? { quotedMessageId } : {}),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
      })

      if (!result.ok) {
        return {
          text: result.reason,
          details: {
            responded: false,
            code: result.code,
            reason: result.reason,
          },
          isError: true,
        }
      }

      if (result.mode === 'no_response') {
        const senderLabel = result.senderBotName
          ? `"${result.senderBotName}" (${result.senderBotId})`
          : result.senderBotId
        return {
          text: `Closed direct message from ${senderLabel} with no response.`,
          details: {
            responded: true,
            mode: 'no_response',
            noResponse: true,
            senderBotId: result.senderBotId,
            ...(result.senderBotName ? { senderBotName: result.senderBotName } : {}),
          },
        }
      }

      const deliveryMode = result.queued ? 'queued behind its active run' : 'delivered and woke the sender'
      const attNote =
        result.attachmentCount && result.attachmentCount > 0
          ? ` with ${result.attachmentCount} ${result.attachmentCount === 1 ? 'attachment' : 'attachments'}`
          : ''
      const quoteNote = result.quotedMessageId !== undefined ? ` (quoting #${result.quotedMessageId})` : ''
      return {
        text: `Direct response${attNote}${quoteNote} ${deliveryMode} for "${result.targetBotName}" (${result.targetBotId}, hop ${result.chain.hops}, chain ${result.chain.chainId}).`,
        details: {
          responded: true,
          delivered: true,
          mode: 'replied',
          targetBotId: result.targetBotId,
          targetBotName: result.targetBotName,
          chain: result.chain,
          queued: result.queued,
          ...(result.messageId ? { messageId: result.messageId } : {}),
          ...(result.outgoingMessageId ? { outgoingMessageId: result.outgoingMessageId } : {}),
          ...(result.quotedMessageId !== undefined ? { quotedMessageId: result.quotedMessageId } : {}),
          ...(result.attachmentCount !== undefined ? { attachmentCount: result.attachmentCount } : {}),
          ...(result.attachmentNames ? { attachmentNames: result.attachmentNames } : {}),
        },
      }
    },
  }
}

function formatChannelDeliveriesSummary(deliveries: readonly ChannelDeliveryRecord[]): string {
  if (deliveries.length === 0) return 'no recipients woken'
  return deliveries
    .map((d) => {
      const mode = d.queued ? 'queued' : 'woken'
      return `"${d.targetBotName}" (${d.targetBotId}, ${mode}, hop ${d.chain.hops})`
    })
    .join(', ')
}

/** Build the `post_channel_message` tool registered under category `'communication'` (channel family messaging). */
export function createPostChannelMessageTool(options: {
  postChannelMessage: NonNullable<CreateCommunicationBotToolsOptions['postChannelMessage']>
}): BotTool {
  return {
    name: 'post_channel_message',
    label: 'Post channel message',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Post a message or reply to your flat bot channel using inline @<handle> mentions and/or replyToSeq (no recipient property; 0, 1, or N woken recipients)',
    description:
      'Post a message (and optionally 1–20 file attachments and/or replyToSeq) to your flat bot channel, appending one canonical message.posted event. Does NOT accept botId, mention, or recipientBotId parameters — recipients are derived exclusively from valid inline @<handle> mentions in text (`@<id>`, `@<name-slug>`, `@<name>`, or `@"Name With Spaces"` resolved strictly against current members of your channel) and, when replyToSeq is provided, the referenced message.posted event’s author (if active and not self), deduplicated by canonical bot ID. Zero-recipient posts (no replyToSeq and no body @handles) are allowed and append to the channel without waking any bot. Multi-mention and reply posts wake/queue each deduplicated recipient once with an independent mandatory respond_to_channel_message obligation and channel_wait task. Self-mentions in text, unknown @tokens (wrap literal @tokens in backticks), ambiguous names, invalid replyToSeq references, fan-out cap violations (default max 10 woken recipients), and guard refusals (profile-configurable hop limit — default 5, 0 = unlimited — cycle detection, and hourly per-bot budgets) fail atomically with zero side effects. Use list_bots (scope: "channel") to discover channel members and channel-scoped handles. For answering a channel message that triggered your current turn, call respond_to_channel_message instead (post_channel_message does NOT satisfy an active channel response obligation). For private direct exchanges with your owner, owned sub-bots, or external top-level peers without channel events, use message_bot and respond_to_message.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'The message text to post to the channel. Mention zero, one, or more same-channel members inline using `@<id>`, `@<name-slug>`, `@<name>`, or `@"Name With Spaces"` (wrap literal @tokens in backticks). May be empty only when attachments are provided.',
        },
        replyToSeq: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional positive integer seq of an existing message.posted event in your channel to reply to. Wakes/queues that event’s author (if active and not self) alongside any inline @<handle> mentions (deduplicated).',
        },
        attachments: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ATTACHMENTS,
          description:
            'Optional 1–20 attachments resolved per woken recipient (each with attachmentId XOR path, optional name, and store default true). On zero-recipient posts, validates attachments and records metadata only.',
          items: ATTACHMENT_ITEMS_SCHEMA,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('post_channel_message', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { delivered: false, aborted: true }, isError: true }
      }
      const validated = validateChannelPostArgs(args, { maxAttachments: MAX_ATTACHMENTS })
      if (!validated.ok) {
        return {
          text: validated.reason,
          details: { delivered: false, code: validated.code, reason: validated.reason },
          isError: true,
        }
      }

      const result = await options.postChannelMessage({
        senderBotId: ctx.botId,
        text: validated.value.text,
        ...(validated.value.attachments?.length ? { attachments: validated.value.attachments } : {}),
        ...(validated.value.replyToSeq !== undefined ? { replyToSeq: validated.value.replyToSeq } : {}),
      })

      if (!result.ok) {
        return {
          text: result.reason,
          details: {
            delivered: false,
            code: result.code,
            reason: result.reason,
            ...(result.candidates ? { candidates: result.candidates } : {}),
          },
          isError: true,
        }
      }

      const attNote =
        result.attachmentCount && result.attachmentCount > 0
          ? ` with ${result.attachmentCount} ${result.attachmentCount === 1 ? 'attachment' : 'attachments'}`
          : ''
      const replyNote = result.replyToSeq !== undefined ? ` replying to #${result.replyToSeq}` : ''
      const deliveryDesc = formatChannelDeliveriesSummary(result.deliveries)
      const firstDelivery = result.deliveries[0]
      return {
        text: `Posted channel message #${result.channelSeq}${replyNote}${attNote} (${deliveryDesc}).`,
        details: {
          delivered: true,
          channelId: result.channelId,
          channelSeq: result.channelSeq,
          mentions: result.mentions,
          ...(result.replyToSeq !== undefined ? { replyToSeq: result.replyToSeq } : {}),
          ...(result.replyToAuthorBotId ? { replyToAuthorBotId: result.replyToAuthorBotId } : {}),
          ...(result.replyToAuthorName ? { replyToAuthorName: result.replyToAuthorName } : {}),
          deliveries: result.deliveries,
          recipientCount: result.deliveries.length,
          ...(firstDelivery
            ? {
                targetBotId: firstDelivery.targetBotId,
                targetBotName: firstDelivery.targetBotName,
                chain: firstDelivery.chain,
                queued: firstDelivery.queued,
                ...(firstDelivery.messageId ? { messageId: firstDelivery.messageId } : {}),
              }
            : {}),
          ...(result.attachmentCount !== undefined ? { attachmentCount: result.attachmentCount } : {}),
          ...(result.attachmentNames ? { attachmentNames: result.attachmentNames } : {}),
          ...(result.partialErrors?.length ? { partialErrors: result.partialErrors } : {}),
        },
      }
    },
  }
}

/** Build the `respond_to_channel_message` tool registered under category `'communication'`. */
export function createRespondToChannelMessageTool(options: {
  respondToChannelMessage: NonNullable<CreateCommunicationBotToolsOptions['respondToChannelMessage']>
}): BotTool {
  return {
    name: 'respond_to_channel_message',
    label: 'Respond to channel message',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Respond to the channel message that triggered your current turn (auto-replies to its seq) or close silently with { noResponse: true }',
    description:
      'Mandatory response tool for channel-triggered turns. Every woken recipient of a channel message (replied-to author and every body-mentioned bot, including FYI mentions) MUST call respond_to_channel_message before normal settlement — plain assistant text is NEVER auto-published to the channel and does NOT satisfy the obligation, and post_channel_message does NOT satisfy the obligation either. Does NOT accept replyToSeq, botId, mention, or recipientBotId: the triggering channel event seq is bound automatically from your active turn context. Call with EITHER { text?, attachments? } (automatically threads a reply with replyToSeq = triggering seq, waking the triggering event’s author if active plus any inline @<handle> mentions in text, deduplicated) OR { noResponse: true } to close your obligation silently without posting, waking anyone, or consuming hop/budget limits. To reply to a different channel event during your turn, use post_channel_message instead. Returns an error outside an active channel-message turn or after already responding on this turn.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'Channel reply text to post (may include inline `@<handle>` mentions; omit when noResponse is true; may be empty only when attachments are provided).',
        },
        attachments: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ATTACHMENTS,
          description:
            'Optional 1–20 attachments resolved per woken recipient (omit when noResponse is true).',
          items: ATTACHMENT_ITEMS_SCHEMA,
        },
        noResponse: {
          type: 'boolean',
          description:
            'Set to true to close your channel response obligation silently without posting a channel message or waking anyone (exempt from hop/budget limits). Mutually exclusive with text and attachments.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('respond_to_channel_message', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { responded: false, aborted: true }, isError: true }
      }
      const validated = validateRespondToChannelArgs(args, { maxAttachments: MAX_ATTACHMENTS })
      if (!validated.ok) {
        return {
          text: validated.reason,
          details: { responded: false, code: validated.code, reason: validated.reason },
          isError: true,
        }
      }

      const result = await options.respondToChannelMessage({
        responderBotId: ctx.botId,
        noResponse: validated.value.noResponse,
        ...(validated.value.text ? { text: validated.value.text } : {}),
        ...(validated.value.attachments?.length ? { attachments: validated.value.attachments } : {}),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
      })

      if (!result.ok) {
        return {
          text: result.reason,
          details: {
            responded: false,
            code: result.code,
            reason: result.reason,
            ...(result.candidates ? { candidates: result.candidates } : {}),
          },
          isError: true,
        }
      }

      if (result.mode === 'no_response') {
        const senderLabel = result.senderBotName
          ? `"${result.senderBotName}" (${result.senderBotId})`
          : result.senderBotId
        return {
          text: `Closed channel message #${result.triggerChannelSeq} from ${senderLabel} with no response.`,
          details: {
            responded: true,
            mode: 'no_response',
            noResponse: true,
            channelId: result.channelId,
            channelSeq: result.triggerChannelSeq,
            triggerChannelSeq: result.triggerChannelSeq,
            senderBotId: result.senderBotId,
            ...(result.senderBotName ? { senderBotName: result.senderBotName } : {}),
            ...(result.turnId ? { turnId: result.turnId } : {}),
          },
        }
      }

      const attNote =
        result.attachmentCount && result.attachmentCount > 0
          ? ` with ${result.attachmentCount} ${result.attachmentCount === 1 ? 'attachment' : 'attachments'}`
          : ''
      const deliveryDesc = formatChannelDeliveriesSummary(result.deliveries)
      return {
        text: `Channel response posted as #${result.responseChannelSeq} (replying to #${result.triggerChannelSeq})${attNote} (${deliveryDesc}).`,
        details: {
          responded: true,
          delivered: true,
          mode: 'replied',
          channelId: result.channelId,
          channelSeq: result.triggerChannelSeq,
          triggerChannelSeq: result.triggerChannelSeq,
          responseChannelSeq: result.responseChannelSeq,
          replyToSeq: result.triggerChannelSeq,
          mentions: result.mentions,
          deliveries: result.deliveries,
          recipientCount: result.deliveries.length,
          ...(result.attachmentCount !== undefined ? { attachmentCount: result.attachmentCount } : {}),
          ...(result.attachmentNames ? { attachmentNames: result.attachmentNames } : {}),
          ...(result.partialErrors?.length ? { partialErrors: result.partialErrors } : {}),
          ...(result.turnId ? { turnId: result.turnId } : {}),
        },
      }
    },
  }
}

/** Build the `read_channel({ limit? })` tool registered under category `'communication'`. */
export function createReadChannelTool(options: {
  readChannel: NonNullable<CreateCommunicationBotToolsOptions['readChannel']>
}): BotTool {
  return {
    name: 'read_channel',
    label: 'Read channel',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Catch up on unseen channel events with full projected text after your durable high-water mark (atomically advances your cursor)',
    description:
      `Read unseen events from your flat bot channel in ascending sequence order (seq > your persisted high-water mark) with full rename-projected message text, replies, mentions, attachment metadata, and lifecycle details, bounded by limit (default ${BOT_CHANNEL_READ_DEFAULT_LIMIT}, max ${BOT_CHANNEL_READ_MAX_LIMIT}) and a per-batch text budget. Atomically advances your durable high-water mark only to the highest event seq actually returned without skipping unread events. Oversized single events include a get_channel_event continuation hint. For cursor-neutral lookup or search of older events, use get_channel_event or search_channel.`,
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: BOT_CHANNEL_READ_MAX_LIMIT,
          description: `Maximum number of events to return in this batch (1–${BOT_CHANNEL_READ_MAX_LIMIT}, default ${BOT_CHANNEL_READ_DEFAULT_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('read_channel', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      const params = asRecord(args)
      let limit: number | undefined
      if (params.limit !== undefined && params.limit !== null) {
        if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1) {
          return {
            text: `Invalid limit: expected a positive integer (1–${BOT_CHANNEL_READ_MAX_LIMIT}).`,
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        limit = params.limit
      }

      const result = await options.readChannel({ botId: ctx.botId, limit })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { code: result.code, reason: result.reason },
          isError: true,
        }
      }

      const header = `Channel ${result.channelId} — highWaterMark: ${result.highWaterMark} (was ${result.previousHighWaterMark}), latestSeq: ${result.latestSeq}, hasMore: ${result.hasMore}`
      if (result.events.length === 0) {
        return {
          text: `${header}\nNo new channel events.`,
          details: {
            channelId: result.channelId,
            events: [],
            previousHighWaterMark: result.previousHighWaterMark,
            highWaterMark: result.highWaterMark,
            latestSeq: result.latestSeq,
            hasMore: result.hasMore,
          },
        }
      }

      const blocks = result.events.map((ev) => ev.rendered || formatChannelEventForReadTool(ev).rendered)
      const tail = result.hasMore ? '\n\nMore unread channel events remain; call read_channel again to continue catching up.' : ''
      return {
        text: `${header}\n\n${blocks.join('\n\n')}${tail}`,
        details: {
          channelId: result.channelId,
          events: result.events,
          previousHighWaterMark: result.previousHighWaterMark,
          highWaterMark: result.highWaterMark,
          latestSeq: result.latestSeq,
          hasMore: result.hasMore,
        },
      }
    },
  }
}

/** Build the cursor-neutral, read-only `get_channel_event({ seq, offset?, maxChars? })` tool. */
export function createGetChannelEventTool(options: {
  getChannelEvent: NonNullable<CreateCommunicationBotToolsOptions['getChannelEvent']>
}): BotTool {
  return {
    name: 'get_channel_event',
    label: 'Get channel event',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Fetch a specific channel event by seq (with optional offset/maxChars chunking) without moving your read_channel cursor',
    description:
      `Cursor-neutral, read-only retrieval of a single channel event by seq in your own flat channel. Never advances your read_channel high-water mark. Returns full rename-projected content, reply metadata, mentions, metadata-only attachments, and deterministic character-offset chunking (offset default 0, maxChars default ${BOT_CHANNEL_EVENT_DEFAULT_MAX_CHARS}, max ${BOT_CHANNEL_EVENT_MAX_CHARS}) for large events.`,
    parameters: {
      type: 'object',
      properties: {
        seq: {
          type: 'integer',
          minimum: 1,
          description: 'Positive integer sequence number of the channel event to retrieve.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Optional 0-based character offset into the event content (default 0).',
        },
        maxChars: {
          type: 'integer',
          minimum: 1,
          maximum: BOT_CHANNEL_EVENT_MAX_CHARS,
          description: `Optional maximum characters of content to return (1–${BOT_CHANNEL_EVENT_MAX_CHARS}, default ${BOT_CHANNEL_EVENT_DEFAULT_MAX_CHARS}).`,
        },
      },
      required: ['seq'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('get_channel_event', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      const params = asRecord(args)
      if (typeof params.seq !== 'number' || !Number.isSafeInteger(params.seq) || params.seq <= 0) {
        return {
          text: 'Invalid seq: provide a positive integer channel event sequence number.',
          details: { code: 'invalid_args' },
          isError: true,
        }
      }
      let offset: number | undefined
      if (params.offset !== undefined && params.offset !== null) {
        if (typeof params.offset !== 'number' || !Number.isSafeInteger(params.offset) || params.offset < 0) {
          return {
            text: 'Invalid offset: expected a non-negative integer.',
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        offset = params.offset
      }
      let maxChars: number | undefined
      if (params.maxChars !== undefined && params.maxChars !== null) {
        if (typeof params.maxChars !== 'number' || !Number.isSafeInteger(params.maxChars) || params.maxChars < 1) {
          return {
            text: `Invalid maxChars: expected a positive integer (1–${BOT_CHANNEL_EVENT_MAX_CHARS}).`,
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        maxChars = params.maxChars
      }

      const result = await options.getChannelEvent({
        botId: ctx.botId,
        seq: params.seq,
        ...(offset !== undefined ? { offset } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
      })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { code: result.code, reason: result.reason },
          isError: true,
        }
      }

      return {
        text: result.rendered,
        details: {
          channelId: result.channelId,
          seq: result.seq,
          type: result.type,
          at: result.at,
          actorBotId: result.actorBotId,
          actorName: result.actorName,
          content: result.content,
          offset: result.offset,
          maxChars: result.maxChars,
          totalChars: result.totalChars,
          returnedChars: result.returnedChars,
          truncated: result.truncated,
          hasMore: result.hasMore,
          nextOffset: result.nextOffset,
          ...(result.mentions ? { mentions: result.mentions } : {}),
          ...(result.replyToSeq !== undefined ? { replyToSeq: result.replyToSeq } : {}),
          ...(result.replyToAuthorBotId ? { replyToAuthorBotId: result.replyToAuthorBotId } : {}),
          ...(result.replyToAuthorName ? { replyToAuthorName: result.replyToAuthorName } : {}),
          ...(result.replyToPreview ? { replyToPreview: result.replyToPreview } : {}),
          ...(result.attachments ? { attachments: result.attachments } : {}),
          event: result.event,
        },
      }
    },
  }
}

/** Build the cursor-neutral, read-only FTS5 `search_channel` tool. */
export function createSearchChannelTool(options: {
  searchChannel: NonNullable<CreateCommunicationBotToolsOptions['searchChannel']>
}): BotTool {
  return {
    name: 'search_channel',
    label: 'Search channel',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Search or filter events in your flat bot channel using FTS5 and structured filters without moving your read_channel cursor',
    description:
      `Cursor-neutral, read-only search over your own flat bot channel history (never scans private bot histories or other channels, and never moves your read_channel high-water mark). Provide query (BM25-ranked FTS5 full-text search) and/or structured filters (types, actor, mention, replyToSeq, afterSeq, beforeSeq). When query is omitted, returns newest-first filtered matches. actor and mention resolve via @handle / display name / canonical ID with historical snapshot fallback so renamed bots remain searchable. Bounded by limit (default ${BOT_CHANNEL_SEARCH_DEFAULT_LIMIT}, max ${BOT_CHANNEL_SEARCH_MAX_LIMIT}). Use get_channel_event({ seq }) to read full content of any hit.`,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional full-text FTS5 search query (required unless at least one filter or seq bound is provided).',
        },
        types: {
          type: 'array',
          items: { type: 'string', enum: [...BOT_CHANNEL_EVENT_TYPES] },
          description: 'Optional event type filter (e.g. ["message.posted"], ["bot.turn.settled"]).',
        },
        actor: {
          type: 'string',
          description: 'Optional event actor filter (@<id>, @<name-slug>, display name, or canonical ID).',
        },
        mention: {
          type: 'string',
          description: 'Optional mentioned recipient filter (@<id>, @<name-slug>, display name, or canonical ID).',
        },
        replyToSeq: {
          type: 'integer',
          minimum: 1,
          description: 'Optional filter for message.posted events replying to this seq.',
        },
        afterSeq: {
          type: 'integer',
          minimum: 0,
          description: 'Optional lower bound (returns events with seq > afterSeq).',
        },
        beforeSeq: {
          type: 'integer',
          minimum: 1,
          description: 'Optional upper bound (returns events with seq < beforeSeq).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: BOT_CHANNEL_SEARCH_MAX_LIMIT,
          description: `Maximum number of matching events to return (1–${BOT_CHANNEL_SEARCH_MAX_LIMIT}, default ${BOT_CHANNEL_SEARCH_DEFAULT_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('search_channel', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      const params = asRecord(args)
      if (params.query !== undefined && typeof params.query !== 'string') {
        return {
          text: 'Invalid query: expected a string.',
          details: { code: 'invalid_args' },
          isError: true,
        }
      }
      const query = typeof params.query === 'string' ? params.query.trim() : ''

      let types: BotChannelEventType[] | undefined
      if (params.types !== undefined) {
        if (!Array.isArray(params.types)) {
          return {
            text: 'Invalid types: expected an array of channel event types.',
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        const invalidTypes = params.types.filter((t) => !isValidBotChannelEventType(t))
        if (invalidTypes.length > 0) {
          return {
            text: `Invalid channel event type(s): ${invalidTypes.map((t) => String(t)).join(', ')}. Allowed: ${BOT_CHANNEL_EVENT_TYPES.join(', ')}.`,
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        if (params.types.length > 0) {
          types = params.types as BotChannelEventType[]
        }
      }

      if (params.actor !== undefined && typeof params.actor !== 'string') {
        return { text: 'Invalid actor: expected a string.', details: { code: 'invalid_args' }, isError: true }
      }
      const actor = typeof params.actor === 'string' ? params.actor.trim() : ''

      if (params.mention !== undefined && typeof params.mention !== 'string') {
        return { text: 'Invalid mention: expected a string.', details: { code: 'invalid_args' }, isError: true }
      }
      const mention = typeof params.mention === 'string' ? params.mention.trim() : ''

      let replyToSeq: number | undefined
      if (params.replyToSeq !== undefined && params.replyToSeq !== null) {
        if (typeof params.replyToSeq !== 'number' || !Number.isSafeInteger(params.replyToSeq) || params.replyToSeq <= 0) {
          return { text: 'Invalid replyToSeq: expected a positive integer.', details: { code: 'invalid_args' }, isError: true }
        }
        replyToSeq = params.replyToSeq
      }

      let afterSeq: number | undefined
      if (params.afterSeq !== undefined && params.afterSeq !== null) {
        if (typeof params.afterSeq !== 'number' || !Number.isSafeInteger(params.afterSeq) || params.afterSeq < 0) {
          return { text: 'Invalid afterSeq: expected a non-negative integer.', details: { code: 'invalid_args' }, isError: true }
        }
        afterSeq = params.afterSeq
      }

      let beforeSeq: number | undefined
      if (params.beforeSeq !== undefined && params.beforeSeq !== null) {
        if (typeof params.beforeSeq !== 'number' || !Number.isSafeInteger(params.beforeSeq) || params.beforeSeq <= 0) {
          return { text: 'Invalid beforeSeq: expected a positive integer.', details: { code: 'invalid_args' }, isError: true }
        }
        beforeSeq = params.beforeSeq
      }

      let limit: number | undefined
      if (params.limit !== undefined && params.limit !== null) {
        if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1) {
          return {
            text: `Invalid limit: expected a positive integer (1–${BOT_CHANNEL_SEARCH_MAX_LIMIT}).`,
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        limit = params.limit
      }

      const hasFilter = Boolean(
        (types && types.length > 0) ||
          actor ||
          mention ||
          replyToSeq !== undefined ||
          afterSeq !== undefined ||
          beforeSeq !== undefined,
      )
      if (!query && !hasFilter) {
        return {
          text: 'Provide a non-empty query or at least one filter (types, actor, mention, replyToSeq, afterSeq, or beforeSeq).',
          details: { code: 'invalid_args' },
          isError: true,
        }
      }

      const result = await options.searchChannel({
        botId: ctx.botId,
        ...(query ? { query } : {}),
        ...(types ? { types } : {}),
        ...(actor ? { actor } : {}),
        ...(mention ? { mention } : {}),
        ...(replyToSeq !== undefined ? { replyToSeq } : {}),
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { code: result.code, reason: result.reason },
          isError: true,
        }
      }

      if (result.hits.length === 0) {
        return {
          text: `Channel ${result.channelId} — 0 matching events.`,
          details: {
            channelId: result.channelId,
            hits: [],
            totalReturned: 0,
          },
        }
      }

      const lines = result.hits.map((hit) => {
        const ts = new Date(hit.at).toISOString()
        const replyPart = hit.replyToSeq !== undefined ? ` (reply to #${hit.replyToSeq})` : ''
        const snippet = hit.excerpt.replace(/\s+/g, ' ').trim()
        return `#${hit.seq} [${hit.type}] (${ts}) ${hit.actorName}${replyPart}: ${snippet}`
      })
      return {
        text: `Channel ${result.channelId} — ${result.totalReturned} matching ${result.totalReturned === 1 ? 'event' : 'events'}:\n${lines.join('\n')}\nUse get_channel_event({ seq }) to read full event content.`,
        details: {
          channelId: result.channelId,
          hits: result.hits,
          totalReturned: result.totalReturned,
        },
      }
    },
  }
}

/** Format a concise, endpoint/key-free summary of Web Push delivery for tool results and audit logs. */
export function formatPushOutcomeSummary(summary: BotNotificationPushSummary | undefined, pushRequested: boolean): string {
  if (!pushRequested || summary?.skippedReason === 'opt_out') {
    return 'device push skipped (push=false)'
  }
  if (!summary) return ''
  if (summary.skippedReason === 'category_disabled') {
    return 'device push skipped (explicit bot notifications disabled)'
  }
  if (summary.skippedReason === 'no_devices' || summary.attempted === 0) {
    return 'no subscribed push devices'
  }
  if (summary.skippedReason === 'unconfigured') {
    return 'device push unavailable'
  }
  const parts = [`pushed to ${summary.delivered}/${summary.attempted} ${summary.attempted === 1 ? 'device' : 'devices'}`]
  if (summary.failed > 0) parts.push(`${summary.failed} failed`)
  if (summary.removed > 0) parts.push(`${summary.removed} expired removed`)
  return parts.join(', ')
}

/** Build the `notify_user({ title?, message, push? })` tool registered under category `'communication'`. */
export function createNotifyUserTool(options: {
  notifyUser: NonNullable<CreateCommunicationBotToolsOptions['notifyUser']>
}): BotTool {
  return {
    name: 'notify_user',
    label: 'Notify user',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Post a durable notification card for the user in this bot’s chat, desktop notification bell, and subscribed Remote Web devices (not for messaging other bots)',
    description:
      'Send a durable, user-visible notification card into this bot’s own chat window, the Desktop notification bell (plus an OS alert when system notifications are enabled and this chat is not open), and enrolled Remote Web push devices (when push is not false and at least one device is subscribed). Sends as the calling bot’s identity without messaging or waking other bots and without starting a new turn. Pass push: false for quiet chat/desktop-only notifications. Use this to notify the logged-in user directly; use post_channel_message to message members of your channel (or message_bot for top-level peer bots) instead.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: `Optional short single-line notification title (up to ${BOT_NOTIFICATION_TITLE_MAX_CHARS} characters).`,
          maxLength: BOT_NOTIFICATION_TITLE_MAX_CHARS,
        },
        message: {
          type: 'string',
          description: `Required notification body shown to the user in this bot’s chat (1–${BOT_NOTIFICATION_MESSAGE_MAX_CHARS} characters).`,
          minLength: 1,
          maxLength: BOT_NOTIFICATION_MESSAGE_MAX_CHARS,
        },
        push: {
          type: 'boolean',
          description:
            'Whether to also send a Web Push notification to enrolled Remote Web devices (defaults to true when devices are subscribed; pass false for quiet chat/desktop-only notifications).',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
    summarize(args) {
      return redact(toolSummary('notify_user', args))
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return {
          text: 'Aborted.',
          activityDetail: 'Aborted',
          details: { notified: false, aborted: true },
          isError: true,
        }
      }
      const params = asRecord(args)
      const validated = validateBotUserNotificationInput({
        title: params.title,
        message: params.message,
        push: params.push,
      })
      if (!validated.ok) {
        const rawPreview = redact(
          formatBotNotificationPreview(
            typeof params.title === 'string' ? params.title : undefined,
            typeof params.message === 'string' ? params.message : undefined,
            120,
          ),
        )
        return {
          text: validated.error,
          activityDetail: rawPreview ? `Invalid notification: ${rawPreview}` : 'Invalid notification input',
          details: { notified: false, code: 'invalid_args' },
          isError: true,
        }
      }

      const result = await options.notifyUser({
        botId: ctx.botId,
        ...(validated.title ? { title: validated.title } : {}),
        message: validated.message,
        push: validated.push,
      })
      const preview = formatBotNotificationPreview(validated.title, validated.message, 160)

      if (!result.ok) {
        return {
          text: result.reason,
          activityDetail: redact(preview || 'Notification failed'),
          details: { notified: false, code: result.code, reason: result.reason },
          isError: true,
        }
      }

      const pushRequested = result.pushRequested ?? validated.push
      const pushNote = formatPushOutcomeSummary(result.pushSummary, pushRequested)
      const auditBase = preview ? `[${result.notificationId}] ${preview}` : `[${result.notificationId}] Notification sent`
      const auditDetail = redact(pushNote ? `${auditBase} (${pushNote})` : auditBase)
      return {
        text: `Notification sent to user in "${result.botName}" (${result.botId}) chat (notificationId: ${result.notificationId}${result.messageId ? `, messageId: #${result.messageId}` : ''}${pushNote ? `; ${pushNote}` : ''}).`,
        activityDetail: auditDetail,
        details: {
          notified: true,
          notificationId: result.notificationId,
          ...(result.messageId ? { messageId: result.messageId } : {}),
          botId: result.botId,
          botName: result.botName,
          chatRef: {
            botId: result.botId,
            ...(result.messageId ? { messageId: result.messageId } : {}),
          },
          ...(validated.title ? { title: validated.title } : {}),
          pushRequested,
          ...(result.pushSummary ? { pushSummary: result.pushSummary } : {}),
          at: result.at,
        },
      }
    },
  }
}

/** Register bot communication tools (`message_bot`, `respond_to_message`, `post_channel_message`, `respond_to_channel_message`, `read_channel`, `get_channel_event`, `search_channel`, and `notify_user`) into `registry`. */
export function registerCommunicationBotTools(
  registry: BotToolRegistry,
  options: CreateCommunicationBotToolsOptions,
): void {
  registry.register(createMessageBotTool(options))
  if (options.respondToMessage) {
    registry.register(createRespondToMessageTool({ respondToMessage: options.respondToMessage }))
  }
  if (options.postChannelMessage) {
    registry.register(createPostChannelMessageTool({ postChannelMessage: options.postChannelMessage }))
  }
  if (options.respondToChannelMessage) {
    registry.register(
      createRespondToChannelMessageTool({ respondToChannelMessage: options.respondToChannelMessage }),
    )
  }
  if (options.readChannel) {
    registry.register(createReadChannelTool({ readChannel: options.readChannel }))
  }
  if (options.getChannelEvent) {
    registry.register(createGetChannelEventTool({ getChannelEvent: options.getChannelEvent }))
  }
  if (options.searchChannel) {
    registry.register(createSearchChannelTool({ searchChannel: options.searchChannel }))
  }
  if (options.notifyUser) {
    registry.register(createNotifyUserTool({ notifyUser: options.notifyUser }))
  }
}
