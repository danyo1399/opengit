/**
 * Bot-to-bot communication platform: loop-prevention guards (hop depth cap,
 * directed-edge cycle detection, and rolling hourly per-bot call/token budgets)
 * and the `message_bot` tool registered under `BotToolRegistry`'s
 * `'communication'` category.
 */
import { randomUUID } from 'node:crypto'
import { toolSummary, type BotNotificationPushSummary, type MessageChainMeta } from '../shared/agentChat'
import {
  BOT_CHANNEL_READ_DEFAULT_LIMIT,
  BOT_CHANNEL_READ_MAX_LIMIT,
  BOT_NOTIFICATION_MESSAGE_MAX_CHARS,
  BOT_NOTIFICATION_TITLE_MAX_CHARS,
  DEFAULT_BOT_BUDGET_WINDOW_MS,
  DEFAULT_BOT_HOURLY_CALL_BUDGET,
  DEFAULT_BOT_HOURLY_TOKEN_BUDGET,
  DEFAULT_BOT_MESSAGE_MAX_HOPS,
  formatBotNotificationPreview,
  formatChannelEventSummary,
  validateBotUserNotificationInput,
  type BotChannelEvent,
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

export interface BotCommunicationGuardConfig {
  /** Maximum hops allowed per bot-to-bot chain before refusing (defaults to 5). */
  maxHops?: number
  /** Maximum outbound `message_bot` calls allowed per bot per rolling window (defaults to 30). */
  maxCallsPerHour?: number
  /** Maximum estimated tokens allowed for bot-to-bot activity per bot per rolling window (defaults to 100,000). */
  maxTokensPerHour?: number
  /** Rolling budget window duration in milliseconds (defaults to 1 hour). */
  windowMs?: number
  /** Optional clock override for deterministic unit testing. */
  now?: () => number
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

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }
  return fallback
}

/**
 * Enforces mandatory loop-prevention guards on bot-to-bot messaging:
 * 1. Rejects self-messages (`A -> A`).
 * 2. Stamps and enforces a per-chain hop cap (default 5 hops).
 * 3. Detects directed-edge cycles so `A -> B -> A -> B` and longer loops stop
 *    while allowing a single request-reply (`A -> B -> A`).
 * 4. Enforces rolling per-bot hourly call and token budgets.
 */
export class BotCommunicationGuard {
  readonly maxHops: number
  readonly maxCallsPerHour: number
  readonly maxTokensPerHour: number
  readonly windowMs: number
  private readonly now: () => number
  private readonly usageByBot = new Map<string, UsageEntry[]>()

  constructor(config: BotCommunicationGuardConfig = {}) {
    this.maxHops = normalizeNonNegativeInt(config.maxHops, DEFAULT_BOT_MESSAGE_MAX_HOPS)
    this.maxCallsPerHour = normalizeNonNegativeInt(config.maxCallsPerHour, DEFAULT_BOT_HOURLY_CALL_BUDGET)
    this.maxTokensPerHour = normalizeNonNegativeInt(config.maxTokensPerHour, DEFAULT_BOT_HOURLY_TOKEN_BUDGET)
    this.windowMs = normalizePositiveInt(config.windowMs, DEFAULT_BOT_BUDGET_WINDOW_MS)
    this.now = config.now ?? Date.now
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

    if (nextHops > this.maxHops) {
      return {
        allowed: false,
        code: 'depth_cap',
        reason: `${prefix}: maximum chain depth of ${this.maxHops} hops reached.`,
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

    if (nextHops > this.maxHops) {
      return {
        allowed: false,
        code: 'depth_cap',
        reason: `${prefix}: maximum chain depth of ${this.maxHops} hops reached.`,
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

export type ReadChannelToolResult =
  | {
      ok: true
      channelId: string
      events: Array<BotChannelEvent & { actorName: string; summary: string }>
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
    targetBotId?: string
    mention?: string
    text: string
    attachments?: readonly unknown[]
  }) => Promise<DispatchBotMessageResult>
  readChannel?: (input: {
    botId: string
    limit?: number
  }) => Promise<ReadChannelToolResult>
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
  'read_channel',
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
      'Send a direct asynchronous request requiring a reply (with optional quotedMessageId) to a permitted bot by @handle or botId (top-level: direct sub-bots or top-level peers; sub-bot: direct parent only)',
    description:
      'Initiate a new direct, asynchronous bot-to-bot request (and optionally 1–20 file attachments and/or an optional quotedMessageId) to a permitted bot and wake it to run headless. Target via `botId` using `@<id>` (stable, rename-proof), `@<name-slug>` (dynamic from current display name, e.g. `@software-architect`), or a bare ID/slug. Direct messages are private and never appended to any channel stream. Permissions: top-level bots may message their direct sub-bots or other top-level peer bots; sub-bots may message ONLY their direct parent bot (siblings, other sub-bots, and unrelated bots are rejected). Use post_channel_message for shared channel collaboration. Use list_bots (scope: "channel", "peers", or "all", with optional search and section filters) to discover permitted bot handles (and look up a stable `@<id>` if a name handle was renamed, shadowed, or ambiguous) and get_bot(botId) to inspect a visible bot’s full public profile and status before contacting it. message_bot starts a direct REQUEST that creates a required response obligation on the recipient and a direct_wait task for you — use it for new tasks, alerts, or follow-ups that require a guaranteed answer. To answer or optionally continue an active direct bot message you received, use respond_to_message instead (which delivers a reply needing no acknowledgement). Recipients of message_bot respond explicitly via respond_to_message (or close with noResponse: true) — there are no automatic replies or settle notifications for direct messages. Optional quotedMessageId must be a positive integer referencing an earlier quotable message in YOUR OWN transcript (never a target-bot or cross-bot ID); get IDs from the message #<id> shown on an incoming bot message header or via bot_search_history. Use quotedMessageId only when quoting a specific excerpt adds needed context (avoid quoting entire messages unnecessarily) — quoting is context/metadata only and does not alter delivery, routing, guards, or budgets. Guarded by a hop limit (max 5), cycle detection, and an hourly per-bot budget.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'Target bot handle or ID (`@<id>`, `@<name-slug>`, bare ID, or bare slug; for top-level bots: a direct sub-bot or another top-level peer; for sub-bots: direct parent bot only).',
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
      'Reply tool for an active direct bot-to-bot message turn. When triggered by a direct request (message_bot), you MUST call respond_to_message before settling — plain assistant text in your own transcript is NOT delivered back and does NOT satisfy the obligation. When triggered by a direct reply (respond_to_message), calling respond_to_message is OPTIONAL: no acknowledgement is required, so finish normally with plain assistant text unless you need to answer, clarify, or continue (do NOT send courtesy acknowledgements like "thanks" or "got it"). Automatically targets the sender of the current direct message — does not accept botId and never posts to a channel. Call with EITHER a reply payload (text, optional 1–20 attachments, optional quotedMessageId referencing an earlier quotable message in your own transcript) OR { noResponse: true } to explicitly close without sending a message. Sending a reply delivers a direct reply with structured reply correlation and optional response context (no reminder enforcement and no reciprocal direct_wait task); if you need a guaranteed answer to a new request or follow-up, use message_bot instead. Reply correlation is automatic and independent of quotedMessageId — use quotedMessageId only when quoting a specific excerpt adds needed context rather than automatically quoting the entire incoming request. Returns an error if called when no direct bot message context is active (such as user prompts, channel mentions, or routine/system wakes) or after already responding on this turn.',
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
      'Post a message to your flat bot channel addressing a member by @<name-slug>, @<id>, @<name>, or same-channel botId and wake them',
    description:
      'Post a message (and optionally 1–20 file attachments) to your flat bot channel, appending a canonical message.posted event and durably waking the mentioned channel member with channel/sequence metadata so it can catch up via read_channel. Use this for shared channel collaboration (owner ↔ sub-bot and sub-bot ↔ sub-bot); for private direct parent ↔ sub-bot or peer messaging without channel events, use message_bot and respond_to_message instead. Address a channel member via mention (`@<id>`, `@<name-slug>`, `@<name>`, or `@"Name With Spaces"`), inline `@<id>`/`@<name-slug>`/`@<name>` in text, or same-channel `botId` (`@<id>`, `@<name-slug>`, or bare ID/slug). Canonical `@<id>` takes precedence over name slugs and display names; one recipient per channel message in v1 (no group/fan-out mentions; self-mention is rejected; ambiguous names return candidate `@<id>` handles; targets outside your channel are rejected). Use list_bots (scope: "channel") to discover channel members and handles. Guarded by a hop limit (max 5), cycle detection, and an hourly per-bot budget. When replying to a channel message, answer once directly rather than continuing a loop.',
    parameters: {
      type: 'object',
      properties: {
        mention: {
          type: 'string',
          description:
            'Same-channel recipient addressed by `@<id>`, `@<name-slug>`, `@<name>`, or `@"Name With Spaces"` (resolved at send time against current channel members).',
        },
        botId: {
          type: 'string',
          description:
            'Optional explicit same-channel target (`@<id>`, `@<name-slug>`, bare ID/slug, or `@<name>`; use stable `@<id>` to disambiguate duplicate names).',
        },
        text: {
          type: 'string',
          description:
            'The message text to post to the channel (may include `@<id>`, `@<name-slug>`, `@<name>`, or `@"Name With Spaces"` when mention and botId are omitted; may be empty only when attachments and a target are provided).',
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
      required: ['text'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('post_channel_message', args)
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
      if (!text && (!attachments || attachments.length === 0)) {
        return {
          text: 'Provide non-empty message text (or attachments).',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }
      if (!rawBotId && !rawMention && !text.includes('@')) {
        return {
          text: 'Provide a same-channel mention ("@<name-slug>", "@<id>", or "@<name>"), botId, or include an @mention in text.',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }

      const result = await options.postChannelMessage({
        senderBotId: ctx.botId,
        ...(rawBotId ? { targetBotId: rawBotId } : {}),
        ...(rawMention ? { mention: rawMention } : {}),
        text,
        ...(attachments?.length ? { attachments } : {}),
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
      const channelNote =
        result.channelId && typeof result.channelSeq === 'number'
          ? `, channel seq #${result.channelSeq}`
          : ''
      return {
        text: `Channel message${attNote} ${deliveryMode} for "${result.targetBotName}" (${result.targetBotId}, hop ${result.chain.hops}, chain ${result.chain.chainId}${channelNote}).`,
        details: {
          delivered: true,
          targetBotId: result.targetBotId,
          targetBotName: result.targetBotName,
          chain: result.chain,
          queued: result.queued,
          ...(result.messageId ? { messageId: result.messageId } : {}),
          ...(result.channelId ? { channelId: result.channelId } : {}),
          ...(result.channelSeq !== undefined ? { channelSeq: result.channelSeq } : {}),
          ...(result.mentions ? { mentions: result.mentions } : {}),
          ...(result.attachmentCount !== undefined ? { attachmentCount: result.attachmentCount } : {}),
          ...(result.attachmentNames ? { attachmentNames: result.attachmentNames } : {}),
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
      'Catch up on unseen channel events after your durable high-water mark (atomically advances your cursor)',
    description:
      `Read unseen events from your flat bot channel in ascending sequence order (seq > your persisted high-water mark), bounded by limit (default ${BOT_CHANNEL_READ_DEFAULT_LIMIT}, max ${BOT_CHANNEL_READ_MAX_LIMIT}). Atomically advances your durable high-water mark to the highest returned event seq without skipping unread events. Call this when woken by a channel mention or after being idle, restarted, or compacted. If hasMore is true, call read_channel again to continue catching up.`,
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

      const lines = result.events.map((ev) => {
        const ts = new Date(ev.at).toISOString()
        const summary = ev.summary || formatChannelEventSummary(ev)
        return `#${ev.seq} [${ev.type}] (${ts}) ${summary}`
      })
      const tail = result.hasMore ? '\nMore unread channel events remain; call read_channel again to continue catching up.' : ''
      return {
        text: `${header}\n${lines.join('\n')}${tail}`,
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

/** Format a concise, endpoint/key-free summary of Web Push delivery for tool results and audit logs. */
function formatPushOutcomeSummary(summary: BotNotificationPushSummary | undefined, pushRequested: boolean): string {
  if (!pushRequested || summary?.skippedReason === 'opt_out') {
    return 'device push skipped (push=false)'
  }
  if (!summary) return ''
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

/** Register bot communication tools (`message_bot`, `respond_to_message`, `post_channel_message`, `read_channel`, and `notify_user`) into `registry`. */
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
  if (options.readChannel) {
    registry.register(createReadChannelTool({ readChannel: options.readChannel }))
  }
  if (options.notifyUser) {
    registry.register(createNotifyUserTool({ notifyUser: options.notifyUser }))
  }
}
