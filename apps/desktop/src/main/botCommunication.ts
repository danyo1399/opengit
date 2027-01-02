/**
 * Bot-to-bot communication platform: loop-prevention guards (hop depth cap,
 * directed-edge cycle detection, and rolling hourly per-bot call/token budgets)
 * and the `message_bot` tool registered under `BotToolRegistry`'s
 * `'communication'` category.
 */
import { randomUUID } from 'node:crypto'
import { toolSummary, type BotNotificationPushSummary, type MessageChainMeta } from '../shared/agentChat'
import {
  BOT_TEAM_EVENT_DEFAULT_MAX_CHARS,
  BOT_TEAM_EVENT_MAX_CHARS,
  BOT_TEAM_EVENT_TYPES,
  BOT_TEAM_READ_DEFAULT_LIMIT,
  BOT_TEAM_READ_MAX_LIMIT,
  BOT_TEAM_SEARCH_DEFAULT_LIMIT,
  BOT_TEAM_SEARCH_MAX_LIMIT,
  BOT_NOTIFICATION_MESSAGE_MAX_CHARS,
  BOT_NOTIFICATION_TITLE_MAX_CHARS,
  DEFAULT_BOT_BUDGET_WINDOW_MS,
  DEFAULT_BOT_TEAM_MAX_FANOUT,
  DEFAULT_BOT_HOURLY_CALL_BUDGET,
  DEFAULT_BOT_HOURLY_TOKEN_BUDGET,
  DEFAULT_BOT_MESSAGE_MAX_HOPS,
  deriveBotNameSlug,
  formatBotNotificationPreview,
  formatTeamEventForReadTool,
  isReservedTeamMemberSlug,
  isValidBotTeamEventType,
  validateBotUserNotificationInput,
  validateTeamPostArgs,
  validateRespondToTeamArgs,
  type BotTeamAttachmentMeta,
  type BotTeamEvent,
  type BotTeamEventType,
  type BotTeamMention,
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
  /** Maximum woken recipients allowed per single team post (defaults to 10). */
  maxTeamFanout?: number
  /** @deprecated Alias for `maxTeamFanout`. */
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
  readonly maxTeamFanout: number
  readonly windowMs: number
  private readonly now: () => number
  private readonly usageByBot = new Map<string, UsageEntry[]>()

  constructor(config: BotCommunicationGuardConfig = {}) {
    this._maxHops = normalizeMaxHops(config.maxHops, DEFAULT_BOT_MESSAGE_MAX_HOPS)
    this.maxCallsPerHour = normalizeNonNegativeInt(config.maxCallsPerHour, DEFAULT_BOT_HOURLY_CALL_BUDGET)
    this.maxTokensPerHour = normalizeNonNegativeInt(config.maxTokensPerHour, DEFAULT_BOT_HOURLY_TOKEN_BUDGET)
    this.maxTeamFanout = normalizeNonNegativeInt(
      config.maxTeamFanout ?? config.maxChannelFanout,
      DEFAULT_BOT_TEAM_MAX_FANOUT,
    )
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
     * Defaults to `true` for direct `bot` origin and `false` for `system` origin (pass `false` for team turns).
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
   * Budget-free chain-only hop depth and directed-edge cycle guard (used by
   * zero-budget cascades such as Team Card watcher wakes).
   *
   * Never checks or mutates hourly call/token budgets, defaults to
   * `allowDirectContinuation: false` (so `A -> B -> A` is allowed within `maxHops`
   * while `A -> B -> A -> B` ping-pong is stopped), and inspects any coalesced
   * paths preserved on `activeChain.coalescedPaths` so coalescing cannot weaken
   * cycle detection.
   */
  evaluateChainOnly(input: {
    senderBotId: string
    targetBotId: string
    activeChain?: MessageChainMeta | null
    allowDirectContinuation?: boolean
    prefix?: string
  }):
    | { allowed: true; nextChain: MessageChainMeta }
    | { allowed: false; code: 'self_message' | 'depth_cap' | 'cycle_detected'; reason: string } {
    const senderBotId = input.senderBotId.trim()
    const targetBotId = input.targetBotId.trim()
    const prefix = input.prefix ?? 'Card watcher notification suppressed'
    const allowDirectContinuation = input.allowDirectContinuation ?? false

    if (!senderBotId || !targetBotId) {
      return {
        allowed: false,
        code: 'self_message',
        reason: `${prefix}: both actor and recipient bot IDs are required.`,
      }
    }
    if (senderBotId === targetBotId) {
      return {
        allowed: false,
        code: 'self_message',
        reason: `${prefix}: a bot cannot wake itself.`,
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

    const isDirectBackAndForth =
      allowDirectContinuation && basePath.length >= 2 && basePath[basePath.length - 2] === targetBotId
    if (!isDirectBackAndForth) {
      const pathsToCheck = [basePath, ...(activeChain?.coalescedPaths ?? [])]
      for (const candidatePath of pathsToCheck) {
        for (let i = 0; i < candidatePath.length - 1; i++) {
          if (candidatePath[i] === senderBotId && candidatePath[i + 1] === targetBotId) {
            return {
              allowed: false,
              code: 'cycle_detected',
              reason: `${prefix}: cycle detected (${senderBotId} -> ${targetBotId} already occurred in chain ${chainId}).`,
            }
          }
        }
      }
    }

    return {
      allowed: true,
      nextChain: {
        chainId,
        hops: nextHops,
        path: nextPath,
        ...(activeChain?.coalescedPaths && activeChain.coalescedPaths.length > 0
          ? { coalescedPaths: activeChain.coalescedPaths.map((p) => [...p]) }
          : {}),
      },
    }
  }

  /**
   * Read-only multi-recipient guard evaluation for team fan-out posts; never mutates the usage ledger.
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
    const prefix = input.originKind === 'system' ? 'System notification refused' : 'Team message refused'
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
        ? normalizeNonNegativeInt(input.maxFanout, this.maxTeamFanout)
        : this.maxTeamFanout
    if (targets.length > effectiveMaxFanout) {
      return {
        allowed: false,
        code: 'fanout_cap',
        reason: `${prefix}: fan-out limit exceeded (${targets.length} woken recipients; maximum is ${effectiveMaxFanout} per post). Use targeted @<slug> mentions instead of @all or narrow the recipients.`,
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
      teamId?: string
      teamSeq?: number
      mentions?: BotTeamMention[]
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

export interface TeamDeliveryRecord {
  targetBotId: string
  targetBotName: string
  queued: boolean
  chain: MessageChainMeta
  messageId?: string
  waitTaskId?: string
}

export type PostTeamMessageResult =
  | {
      ok: true
      teamId: string
      teamSeq: number
      mentions: BotTeamMention[]
      mentionAll?: boolean
      replyToSeq?: number
      replyToAuthorBotId?: string
      replyToAuthorName?: string
      deliveries: TeamDeliveryRecord[]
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

export type RespondToTeamMessageResult =
  | {
      ok: true
      mode: 'replied'
      teamId: string
      triggerTeamSeq: number
      responseTeamSeq: number
      mentions: BotTeamMention[]
      mentionAll?: boolean
      deliveries: TeamDeliveryRecord[]
      attachmentCount?: number
      attachmentNames?: string[]
      partialErrors?: Array<{ targetBotId: string; targetBotName: string; reason: string }>
      turnId?: string
    }
  | {
      ok: true
      mode: 'no_response'
      teamId: string
      triggerTeamSeq: number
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

export type ReadTeamToolEvent = BotTeamEvent & {
  actorName: string
  actorSlug?: string | null
  actorMention?: string
  summary: string
  rendered: string
  projectedText?: string
  mentionAll?: boolean
  mentions?: Array<BotTeamMention & { slug: string | null; mention: string; displayName: string }>
  replyToAuthorName?: string
  replyToAuthorSlug?: string | null
  replyToAuthorMention?: string
  truncated?: boolean
  totalChars?: number
  nextOffset?: number | null
}

export type ReadTeamToolResult =
  | {
      ok: true
      teamId: string
      events: ReadTeamToolEvent[]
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

export type GetTeamEventToolResult =
  | {
      ok: true
      teamId: string
      seq: number
      type: BotTeamEventType
      at: number
      actorBotId: string
      actorName: string
      actorSlug?: string | null
      actorMention?: string
      event: BotTeamEvent
      rendered: string
      content: string
      offset: number
      maxChars: number
      totalChars: number
      returnedChars: number
      truncated: boolean
      hasMore: boolean
      nextOffset: number | null
      mentionAll?: boolean
      mentions?: Array<BotTeamMention & { slug: string | null; mention: string; displayName: string }>
      replyToSeq?: number
      replyToAuthorBotId?: string
      replyToAuthorName?: string
      replyToAuthorSlug?: string | null
      replyToAuthorMention?: string
      replyToPreview?: string
      attachments?: BotTeamAttachmentMeta[]
    }
  | {
      ok: false
      code: 'not_found' | 'invalid_args' | 'degraded'
      reason: string
    }

export interface SearchTeamToolHit {
  seq: number
  type: BotTeamEventType
  at: number
  actorBotId: string
  actorName: string
  actorSlug?: string | null
  actorMention?: string
  rank: number | null
  excerpt: string
  summary: string
  replyToSeq?: number
  replyToAuthorBotId?: string
  replyToAuthorName?: string
  replyToAuthorSlug?: string | null
  replyToAuthorMention?: string
  mentionAll?: boolean
  mentions?: Array<BotTeamMention & { slug: string | null; mention: string; displayName: string }>
  attachments?: BotTeamAttachmentMeta[]
  event: BotTeamEvent
}

export type SearchTeamToolResult =
  | {
      ok: true
      teamId: string
      hits: SearchTeamToolHit[]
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
  postTeamMessage?: (input: {
    senderBotId: string
    text: string
    attachments?: readonly unknown[]
    replyToSeq?: number
  }) => Promise<PostTeamMessageResult>
  respondToTeamMessage?: (input: {
    responderBotId: string
    noResponse?: boolean
    text?: string
    attachments?: readonly unknown[]
    toolCallId?: string
  }) => Promise<RespondToTeamMessageResult>
  readTeam?: (input: {
    botId: string
    limit?: number
  }) => Promise<ReadTeamToolResult>
  getTeamEvent?: (input: {
    botId: string
    seq: number
    offset?: number
    maxChars?: number
  }) => Promise<GetTeamEventToolResult>
  searchTeam?: (input: {
    botId: string
    query?: string
    types?: readonly BotTeamEventType[]
    actor?: string
    mention?: string
    replyToSeq?: number
    afterSeq?: number
    beforeSeq?: number
    limit?: number
  }) => Promise<SearchTeamToolResult>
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
  'post_team_message',
  'respond_to_team_message',
  'read_team',
  'get_team_event',
  'search_team',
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
      'Send a direct asynchronous request requiring a reply (with optional quotedMessageId) to a permitted bot by @handle or botId (team leader: direct team members or top-level peers; team member: team leader or top-level peers)',
    description:
      'Initiate a new direct, asynchronous bot-to-bot request (and optionally 1–20 file attachments and/or an optional quotedMessageId) to a permitted bot and wake it to run headless. Target via `botId` using `@<id>` (stable, rename-proof), `@<name-slug>` (dynamic from current display name, e.g. `@software-architect`), or a bare ID/slug (`@all` broadcasts are NOT supported in direct message_bot — use post_team_message with `@all` for team broadcasts). Direct messages are private and never appended to any team activity stream. Permissions: top-level team leaders may message their direct team members or other top-level peer bots; team members (sub-bots) may message their team leader or any top-level peer bot (sibling team members are rejected with a post_team_message hint; foreign team members are private and invisible). Use post_team_message for shared team collaboration. Use list_bots (scope: "team", "peers", or "all", with optional search and section filters) to discover permitted bot handles (and look up a stable `@<id>` if a name handle was renamed, shadowed, or ambiguous) and get_bot(botId) to inspect a visible bot’s full public profile and status before contacting it. message_bot starts a direct REQUEST that creates a required response obligation on the recipient and a direct_wait task for you — use it for new tasks, alerts, or follow-ups that require a guaranteed answer. To answer or optionally continue an active direct bot message you received (including replying back to a foreign team member that messaged a top-level bot), use respond_to_message instead (which delivers a reply needing no acknowledgement). Recipients of message_bot respond explicitly via respond_to_message (or close with noResponse: true) — there are no automatic replies or settle notifications for direct messages. Optional quotedMessageId must be a positive integer referencing an earlier quotable message in YOUR OWN transcript (never a target-bot or cross-bot ID); get IDs from the message #<id> shown on an incoming bot message header or via bot_search_history. Use quotedMessageId only when quoting a specific excerpt adds needed context (avoid quoting entire messages unnecessarily) — quoting is context/metadata only and does not alter delivery, routing, guards, or budgets. Guarded by a profile-configurable hop limit (default 5; 0 = unlimited), cycle detection, and an hourly per-bot budget.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'Target bot handle or ID (`@<id>`, `@<name-slug>`, bare ID, or bare slug; for team leaders: a direct team member or another top-level peer; for team members: team leader or any top-level peer bot).',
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
          text: 'message_bot does not accept a "mention" parameter; pass "botId" with @<id>, @<name-slug>, or a bare ID/slug (or use post_team_message for team mentions).',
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
      'Reply tool for an active direct bot-to-bot message turn. When triggered by a direct request (message_bot), you MUST call respond_to_message before settling — plain assistant text in your own transcript is NOT delivered back and does NOT satisfy the obligation. When triggered by a direct reply (respond_to_message), calling respond_to_message is OPTIONAL: no acknowledgement is required, so finish normally with plain assistant text unless you need to answer, clarify, or continue (do NOT send courtesy acknowledgements like "thanks" or "got it"). Automatically targets the sender of the current direct message (including replying back to another team’s member that directly messaged a top-level bot) — does not accept botId and never posts to a team activity stream. Call with EITHER a reply payload (text, optional 1–20 attachments, optional quotedMessageId referencing an earlier quotable message in your own transcript) OR { noResponse: true } to explicitly close without sending a message. Sending a reply delivers a direct reply with structured reply correlation and optional response context (no reminder enforcement and no reciprocal direct_wait task); if you need a guaranteed answer to a new request or follow-up, use message_bot to a permitted bot instead. Reply correlation is automatic and independent of quotedMessageId — use quotedMessageId only when quoting a specific excerpt adds needed context rather than automatically quoting the entire incoming request. Returns an error if called when no direct bot message context is active (such as user prompts, team mentions, or routine/system wakes) or after already responding on this turn.',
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
            'Set to true to explicitly close the pending direct-message response obligation without sending a reply or posting to any team. Mutually exclusive with text, attachments, and quotedMessageId.',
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

function formatTeamDeliveriesSummary(deliveries: readonly TeamDeliveryRecord[]): string {
  if (deliveries.length === 0) return 'no recipients woken'
  return deliveries
    .map((d) => {
      const mode = d.queued ? 'queued' : 'woken'
      const slug = deriveBotNameSlug(d.targetBotName)
      const label = slug && !isReservedTeamMemberSlug(slug) ? `@${slug}` : `"${d.targetBotName}"`
      return `${label} (${d.targetBotId}, ${mode}, hop ${d.chain.hops})`
    })
    .join(', ')
}

/** Build the `post_team_message` tool registered under category `'communication'` (team messaging). */
export function createPostTeamMessageTool(options: {
  postTeamMessage: NonNullable<CreateCommunicationBotToolsOptions['postTeamMessage']>
}): BotTool {
  return {
    name: 'post_team_message',
    label: 'Post team message',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Post a message or reply to your flat bot team using inline @<slug> mentions or @all broadcast and/or replyToSeq (no recipient property; 0, 1, or N woken recipients)',
    description:
      'Post a message (and optionally 1–20 file attachments and/or replyToSeq) to your flat bot team, appending one canonical message.posted event to team activity. Does NOT accept botId, mention, or recipientBotId parameters — recipients are derived exclusively from valid inline `@<slug>` mentions in text (case-insensitive ASCII slug derived from each team member’s unique display name; `@<canonical-id>` when id !== slug, `@Display Name`, and `@"Display Name"` are rejected atomically), the reserved `@all` broadcast token (case-insensitive, outside backticks/code fences), and, when replyToSeq is provided, the referenced message.posted event’s author (if active and not self), deduplicated by canonical bot ID. `@all` expands to every other current team member excluding you (leader + direct sub-bots; rejected on solo teams with no other members); prefer targeted `@<slug>` mentions unless the entire team truly needs to be woken. Zero-recipient posts (no replyToSeq, no `@<slug>` mentions, and no `@all`) remain the silent option and append to team activity without waking any bot. Multi-mention, `@all` broadcast, and reply posts wake/queue each deduplicated recipient once with an independent mandatory respond_to_team_message obligation (reply or { noResponse: true }) and team_wait task. Self-mentions in text, unknown @tokens (wrap literal `@tokens` including `` `@all` `` in backticks), solo-team `@all`, legacy duplicate/unsluggable team members, invalid replyToSeq references, fan-out cap violations (default max 10 woken recipients — use targeted `@<slug>` mentions if exceeded), and guard refusals (profile-configurable hop limit — default 5, 0 = unlimited — cycle detection, and hourly per-bot budgets) fail atomically with zero side effects. Call list_bots (scope: "team") to inspect each team member’s `slug` and `mention` (`@<slug>`). For answering a team message that triggered your current turn, call respond_to_team_message instead (post_team_message does NOT satisfy an active team response obligation). For private direct exchanges with your team leader, direct team members, or external top-level peers without team events, use message_bot and respond_to_message.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'The message text to post to the team. Mention zero, one, or more same-team members inline using `@<slug>` (case-insensitive; call list_bots(scope: "team") for teammate slugs), or use reserved `@all` to wake every other current team member (excludes you; rejected on solo teams; prefer targeted `@<slug>` mentions; wrap literal @tokens such as `` `@all` `` in backticks). Omit mentions for a silent team update. May be empty only when attachments are provided.',
        },
        replyToSeq: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional positive integer seq of an existing message.posted event in your team to reply to. Wakes/queues that event’s author (if active and not self) alongside any inline `@<slug>` mentions (deduplicated).',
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
      return toolSummary('post_team_message', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { delivered: false, aborted: true }, isError: true }
      }
      const validated = validateTeamPostArgs(args, { maxAttachments: MAX_ATTACHMENTS })
      if (!validated.ok) {
        return {
          text: validated.reason,
          details: { delivered: false, code: validated.code, reason: validated.reason },
          isError: true,
        }
      }

      const result = await options.postTeamMessage({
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
      const broadcastNote = result.mentionAll ? ' (@all broadcast)' : ''
      const replyNote = result.replyToSeq !== undefined ? ` replying to #${result.replyToSeq}` : ''
      const deliveryDesc = formatTeamDeliveriesSummary(result.deliveries)
      const firstDelivery = result.deliveries[0]
      return {
        text: `Posted team message #${result.teamSeq}${broadcastNote}${replyNote}${attNote} (${deliveryDesc}).`,
        details: {
          delivered: true,
          teamId: result.teamId,
          teamSeq: result.teamSeq,
          mentions: result.mentions,
          ...(result.mentionAll ? { mentionAll: true } : {}),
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

/** Build the `respond_to_team_message` tool registered under category `'communication'`. */
export function createRespondToTeamMessageTool(options: {
  respondToTeamMessage: NonNullable<CreateCommunicationBotToolsOptions['respondToTeamMessage']>
}): BotTool {
  return {
    name: 'respond_to_team_message',
    label: 'Respond to team message',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Respond to the team message that triggered your current turn (auto-replies to its seq) or close silently with { noResponse: true }',
    description:
      'Mandatory response tool for team-triggered turns. Every woken recipient of a team message (replied-to author, body-mentioned bot, or expanded `@all` broadcast recipient, including FYI mentions) MUST call respond_to_team_message before normal settlement — plain assistant text is NEVER auto-published to the team and does NOT satisfy the obligation, and post_team_message does NOT satisfy the obligation either. Does NOT accept replyToSeq, botId, mention, or recipientBotId: the triggering team event seq is bound automatically from your active turn context. Call with EITHER { text?, attachments? } (automatically threads a reply with replyToSeq = triggering seq, waking the triggering event’s author if active plus any inline `@<slug>` mentions or reserved `@all` broadcast in text — call list_bots(scope: "team") for teammate slugs; `@all` wakes all other current team members excluding you, deduplicated with the triggering author, giving each a mandatory response obligation and subject to the default 10-recipient fan-out cap; prefer targeted `@<slug>` mentions unless everyone needs to be woken) OR { noResponse: true } to close your obligation silently without posting, waking anyone, or consuming hop/budget limits. To reply to a different team event or post a silent zero-mention update during your turn, use post_team_message instead. Returns an error outside an active team-message turn or after already responding on this turn.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'Team reply text to post (may include inline `@<slug>` mentions or reserved `@all` broadcast — prefer targeted `@<slug>` mentions and wrap literal `@tokens` in backticks; omit when noResponse is true; may be empty only when attachments are provided).',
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
            'Set to true to close your team response obligation silently without posting a team message or waking anyone (exempt from hop/budget limits). Mutually exclusive with text and attachments.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('respond_to_team_message', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { responded: false, aborted: true }, isError: true }
      }
      const validated = validateRespondToTeamArgs(args, { maxAttachments: MAX_ATTACHMENTS })
      if (!validated.ok) {
        return {
          text: validated.reason,
          details: { responded: false, code: validated.code, reason: validated.reason },
          isError: true,
        }
      }

      const result = await options.respondToTeamMessage({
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
          text: `Closed team message #${result.triggerTeamSeq} from ${senderLabel} with no response.`,
          details: {
            responded: true,
            mode: 'no_response',
            noResponse: true,
            teamId: result.teamId,
            teamSeq: result.triggerTeamSeq,
            triggerTeamSeq: result.triggerTeamSeq,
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
      const broadcastNote = result.mentionAll ? ' (@all broadcast)' : ''
      const deliveryDesc = formatTeamDeliveriesSummary(result.deliveries)
      return {
        text: `Team response posted as #${result.responseTeamSeq}${broadcastNote} (replying to #${result.triggerTeamSeq})${attNote} (${deliveryDesc}).`,
        details: {
          responded: true,
          delivered: true,
          mode: 'replied',
          teamId: result.teamId,
          teamSeq: result.triggerTeamSeq,
          triggerTeamSeq: result.triggerTeamSeq,
          responseTeamSeq: result.responseTeamSeq,
          replyToSeq: result.triggerTeamSeq,
          mentions: result.mentions,
          ...(result.mentionAll ? { mentionAll: true } : {}),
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

/** Build the `read_team({ limit? })` tool registered under category `'communication'`. */
export function createReadTeamTool(options: {
  readTeam: NonNullable<CreateCommunicationBotToolsOptions['readTeam']>
}): BotTool {
  return {
    name: 'read_team',
    label: 'Read team',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Catch up on unseen team activity with full projected text after your durable high-water mark (atomically advances your cursor)',
    description:
      `Read unseen events from your flat bot team in ascending sequence order (seq > your persisted high-water mark) with full rename-projected message text, replies, mentions, attachment metadata, and lifecycle details, bounded by limit (default ${BOT_TEAM_READ_DEFAULT_LIMIT}, max ${BOT_TEAM_READ_MAX_LIMIT}) and a per-batch text budget. Atomically advances your durable high-water mark only to the highest event seq actually returned without skipping unread events. Oversized single events include a get_team_event continuation hint. For cursor-neutral lookup or search of older events, use get_team_event or search_team.`,
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: BOT_TEAM_READ_MAX_LIMIT,
          description: `Maximum number of events to return in this batch (1–${BOT_TEAM_READ_MAX_LIMIT}, default ${BOT_TEAM_READ_DEFAULT_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('read_team', args)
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
            text: `Invalid limit: expected a positive integer (1–${BOT_TEAM_READ_MAX_LIMIT}).`,
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        limit = params.limit
      }

      const result = await options.readTeam({ botId: ctx.botId, limit })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { code: result.code, reason: result.reason },
          isError: true,
        }
      }

      const header = `Team ${result.teamId} — highWaterMark: ${result.highWaterMark} (was ${result.previousHighWaterMark}), latestSeq: ${result.latestSeq}, hasMore: ${result.hasMore}`
      if (result.events.length === 0) {
        return {
          text: `${header}\nNo new team activity.`,
          details: {
            teamId: result.teamId,
            events: [],
            previousHighWaterMark: result.previousHighWaterMark,
            highWaterMark: result.highWaterMark,
            latestSeq: result.latestSeq,
            hasMore: result.hasMore,
          },
        }
      }

      const blocks = result.events.map((ev) => ev.rendered || formatTeamEventForReadTool(ev).rendered)
      const tail = result.hasMore ? '\n\nMore unread team events remain; call read_team again to continue catching up.' : ''
      return {
        text: `${header}\n\n${blocks.join('\n\n')}${tail}`,
        details: {
          teamId: result.teamId,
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

/** Build the cursor-neutral, read-only `get_team_event({ seq, offset?, maxChars? })` tool. */
export function createGetTeamEventTool(options: {
  getTeamEvent: NonNullable<CreateCommunicationBotToolsOptions['getTeamEvent']>
}): BotTool {
  return {
    name: 'get_team_event',
    label: 'Get team event',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Fetch a specific team event by seq (with optional offset/maxChars chunking) without moving your read_team cursor',
    description:
      `Cursor-neutral, read-only retrieval of a single team event by seq in your own flat team. Never advances your read_team high-water mark. Returns full rename-projected content, reply metadata, mentions, metadata-only attachments, and deterministic character-offset chunking (offset default 0, maxChars default ${BOT_TEAM_EVENT_DEFAULT_MAX_CHARS}, max ${BOT_TEAM_EVENT_MAX_CHARS}) for large events.`,
    parameters: {
      type: 'object',
      properties: {
        seq: {
          type: 'integer',
          minimum: 1,
          description: 'Positive integer sequence number of the team event to retrieve.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Optional 0-based character offset into the event content (default 0).',
        },
        maxChars: {
          type: 'integer',
          minimum: 1,
          maximum: BOT_TEAM_EVENT_MAX_CHARS,
          description: `Optional maximum characters of content to return (1–${BOT_TEAM_EVENT_MAX_CHARS}, default ${BOT_TEAM_EVENT_DEFAULT_MAX_CHARS}).`,
        },
      },
      required: ['seq'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('get_team_event', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      const params = asRecord(args)
      if (typeof params.seq !== 'number' || !Number.isSafeInteger(params.seq) || params.seq <= 0) {
        return {
          text: 'Invalid seq: provide a positive integer team event sequence number.',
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
            text: `Invalid maxChars: expected a positive integer (1–${BOT_TEAM_EVENT_MAX_CHARS}).`,
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        maxChars = params.maxChars
      }

      const result = await options.getTeamEvent({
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
          teamId: result.teamId,
          seq: result.seq,
          type: result.type,
          at: result.at,
          actorBotId: result.actorBotId,
          actorName: result.actorName,
          ...(result.actorSlug !== undefined ? { actorSlug: result.actorSlug } : {}),
          ...(result.actorMention ? { actorMention: result.actorMention } : {}),
          content: result.content,
          offset: result.offset,
          maxChars: result.maxChars,
          totalChars: result.totalChars,
          returnedChars: result.returnedChars,
          truncated: result.truncated,
          hasMore: result.hasMore,
          nextOffset: result.nextOffset,
          ...(result.mentionAll ? { mentionAll: true } : {}),
          ...(result.mentions ? { mentions: result.mentions } : {}),
          ...(result.replyToSeq !== undefined ? { replyToSeq: result.replyToSeq } : {}),
          ...(result.replyToAuthorBotId ? { replyToAuthorBotId: result.replyToAuthorBotId } : {}),
          ...(result.replyToAuthorName ? { replyToAuthorName: result.replyToAuthorName } : {}),
          ...(result.replyToAuthorSlug !== undefined ? { replyToAuthorSlug: result.replyToAuthorSlug } : {}),
          ...(result.replyToAuthorMention ? { replyToAuthorMention: result.replyToAuthorMention } : {}),
          ...(result.replyToPreview ? { replyToPreview: result.replyToPreview } : {}),
          ...(result.attachments ? { attachments: result.attachments } : {}),
          event: result.event,
        },
      }
    },
  }
}

/** Build the cursor-neutral, read-only FTS5 `search_team` tool. */
export function createSearchTeamTool(options: {
  searchTeam: NonNullable<CreateCommunicationBotToolsOptions['searchTeam']>
}): BotTool {
  return {
    name: 'search_team',
    label: 'Search team',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Search or filter events in your flat bot team using FTS5 and structured filters without moving your read_team cursor',
    description:
      `Cursor-neutral, read-only search over your own flat bot team activity history (never scans private bot histories or other teams, and never moves your read_team high-water mark). Provide query (BM25-ranked FTS5 full-text search) and/or structured filters (types, actor, mention, replyToSeq, afterSeq, beforeSeq). When query is omitted, returns newest-first filtered matches. actor and mention resolve via @handle / display name / canonical ID with historical snapshot fallback so renamed bots remain searchable; pass mention: "@all" (or "all") to filter specifically for @all broadcast messages, while filtering by a specific member also matches @all broadcasts where that member was an expanded recipient. Bounded by limit (default ${BOT_TEAM_SEARCH_DEFAULT_LIMIT}, max ${BOT_TEAM_SEARCH_MAX_LIMIT}). Use get_team_event({ seq }) to read full content of any hit.`,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional full-text FTS5 search query (required unless at least one filter or seq bound is provided).',
        },
        types: {
          type: 'array',
          items: { type: 'string', enum: [...BOT_TEAM_EVENT_TYPES] },
          description: 'Optional event type filter (e.g. ["message.posted"], ["bot.turn.settled"]).',
        },
        actor: {
          type: 'string',
          description: 'Optional event actor filter (@<id>, @<name-slug>, display name, or canonical ID).',
        },
        mention: {
          type: 'string',
          description: 'Optional mentioned recipient filter (@<id>, @<name-slug>, display name, canonical ID, or "@all" / "all" to filter specifically for @all broadcasts).',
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
          maximum: BOT_TEAM_SEARCH_MAX_LIMIT,
          description: `Maximum number of matching events to return (1–${BOT_TEAM_SEARCH_MAX_LIMIT}, default ${BOT_TEAM_SEARCH_DEFAULT_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('search_team', args)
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

      let types: BotTeamEventType[] | undefined
      if (params.types !== undefined) {
        if (!Array.isArray(params.types)) {
          return {
            text: 'Invalid types: expected an array of team event types.',
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        const invalidTypes = params.types.filter((t) => !isValidBotTeamEventType(t))
        if (invalidTypes.length > 0) {
          return {
            text: `Invalid team event type(s): ${invalidTypes.map((t) => String(t)).join(', ')}. Allowed: ${BOT_TEAM_EVENT_TYPES.join(', ')}.`,
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
        if (params.types.length > 0) {
          types = params.types as BotTeamEventType[]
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
            text: `Invalid limit: expected a positive integer (1–${BOT_TEAM_SEARCH_MAX_LIMIT}).`,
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

      const result = await options.searchTeam({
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
          text: `Team ${result.teamId} — 0 matching events.`,
          details: {
            teamId: result.teamId,
            hits: [],
            totalReturned: 0,
          },
        }
      }

      const lines = result.hits.map((hit) => {
        const ts = new Date(hit.at).toISOString()
        const replyPart = hit.replyToSeq !== undefined ? ` (reply to #${hit.replyToSeq})` : ''
        const broadcastPart = hit.mentionAll ? ' → @all' : ''
        const snippet = hit.excerpt.replace(/\s+/g, ' ').trim()
        const actorLabel = hit.actorMention || hit.actorName
        return `#${hit.seq} [${hit.type}] (${ts}) ${actorLabel}${replyPart}${broadcastPart}: ${snippet}`
      })
      return {
        text: `Team ${result.teamId} — ${result.totalReturned} matching ${result.totalReturned === 1 ? 'event' : 'events'}:\n${lines.join('\n')}\nUse get_team_event({ seq }) to read full event content.`,
        details: {
          teamId: result.teamId,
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
      'Send a durable, user-visible notification card into this bot’s own chat window, the Desktop notification bell (plus an OS alert when system notifications are enabled and this chat is not open), and enrolled Remote Web push devices (when push is not false and at least one device is subscribed). Sends as the calling bot’s identity without messaging or waking other bots and without starting a new turn. Pass push: false for quiet chat/desktop-only notifications. Use this to notify the logged-in user directly; use post_team_message to message members of your team (or message_bot for top-level peer bots) instead.',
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

/** Register bot communication tools (`message_bot`, `respond_to_message`, `post_team_message`, `respond_to_team_message`, `read_team`, `get_team_event`, `search_team`, and `notify_user`) into `registry`. */
export function registerCommunicationBotTools(
  registry: BotToolRegistry,
  options: CreateCommunicationBotToolsOptions,
): void {
  registry.register(createMessageBotTool(options))
  if (options.respondToMessage) {
    registry.register(createRespondToMessageTool({ respondToMessage: options.respondToMessage }))
  }
  if (options.postTeamMessage) {
    registry.register(createPostTeamMessageTool({ postTeamMessage: options.postTeamMessage }))
  }
  if (options.respondToTeamMessage) {
    registry.register(
      createRespondToTeamMessageTool({ respondToTeamMessage: options.respondToTeamMessage }),
    )
  }
  if (options.readTeam) {
    registry.register(createReadTeamTool({ readTeam: options.readTeam }))
  }
  if (options.getTeamEvent) {
    registry.register(createGetTeamEventTool({ getTeamEvent: options.getTeamEvent }))
  }
  if (options.searchTeam) {
    registry.register(createSearchTeamTool({ searchTeam: options.searchTeam }))
  }
  if (options.notifyUser) {
    registry.register(createNotifyUserTool({ notifyUser: options.notifyUser }))
  }
}
