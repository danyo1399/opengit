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
  }): BotCommunicationEvaluation {
    const senderBotId = input.senderBotId.trim()
    const targetBotId = input.targetBotId.trim()
    const prefix = input.originKind === 'system' ? 'System notification refused' : 'Bot-to-bot message refused'
    const checkTargetBudget = input.checkTargetBudget ?? input.originKind === 'system'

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

    // Refuse if the directed edge senderBotId -> targetBotId already appeared in this chain.
    // This permits single request-reply (A->B->A, A->B->C->B) while stopping A->B->A->B and longer loops.
    for (let i = 0; i < basePath.length - 1; i++) {
      if (basePath[i] === senderBotId && basePath[i + 1] === targetBotId) {
        return {
          allowed: false,
          code: 'cycle_detected',
          reason: `${prefix}: cycle detected (${senderBotId} -> ${targetBotId} already occurred in chain ${chainId}).`,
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

export interface CreateCommunicationBotToolsOptions {
  dispatchMessage: (input: {
    senderBotId: string
    targetBotId: string
    text: string
    attachments?: readonly unknown[]
    quotedMessageId?: number
  }) => Promise<DispatchBotMessageResult>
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

/** Build the `message_bot` tool registered under category `'communication'` (top-level peer bots only). */
export function createMessageBotTool(options: CreateCommunicationBotToolsOptions): BotTool {
  return {
    name: 'message_bot',
    label: 'Message bot',
    category: 'communication',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet:
      'Send a message (with optional quotedMessageId from your own transcript) to another top-level peer bot across channels by botId and wake it to run headless (top-level bots only; use post_channel_message for sub-bots)',
    description:
      'Send a message (and optionally 1–20 file attachments and/or an optional quotedMessageId) to another top-level peer bot in a separate channel by botId and wake it to run headless. Top-level peer messaging only: sub-bots cannot call message_bot, and message_bot rejects sub-bot targets. To communicate with sub-bots or other members of your flat channel, use post_channel_message instead. Use list_bots (scope: "peers" or "all") to discover top-level peer bot IDs. Optional quotedMessageId must be a positive integer referencing an earlier quotable message in YOUR OWN transcript (never a target-bot or cross-bot ID); get IDs from the message #<id> shown on an incoming bot message header or via bot_search_history. The server builds a bounded quoted excerpt with attribution as context/metadata only — quoting does not alter delivery, routing, guards, or budgets. Guarded by a hop limit (max 5), cycle detection, and an hourly per-bot budget. When replying to a bot-origin message, answer once directly rather than continuing a loop.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'Target top-level peer bot ID (cannot target sub-bots; use post_channel_message for channel members).',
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
      if (rawMention || rawBotId.startsWith('@')) {
        return {
          text: 'message_bot is for top-level peer bots by botId only. Use post_channel_message for @<name> channel mentions.',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }
      if (!rawBotId) {
        return {
          text: 'Provide a non-empty target top-level peer botId.',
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
          ...(result.quotedMessageId !== undefined ? { quotedMessageId: result.quotedMessageId } : {}),
          ...(result.attachmentCount !== undefined ? { attachmentCount: result.attachmentCount } : {}),
          ...(result.attachmentNames ? { attachmentNames: result.attachmentNames } : {}),
        },
      }
    },
  }
}

/** Build the `post_channel_message` tool registered under category `'communication'` (channel-only family messaging). */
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
      'Post a message to your flat bot channel addressing a member by @<name> mention (or same-channel botId) and wake them',
    description:
      'Post a message (and optionally 1–20 file attachments) to your flat bot channel, appending a canonical message.posted event and durably waking the mentioned channel member with channel/sequence metadata so it can catch up via read_channel. This is the sole bot-to-bot messaging tool for all channel members (owner ↔ sub-bot and sub-bot ↔ sub-bot). Address a channel member via mention: "@<name>", inline @<name> in text, or same-channel botId (for disambiguating duplicate names). One recipient per channel message in v1 (no group/fan-out mentions; self-mention is rejected; ambiguous names return candidate botIds; targets outside your channel are rejected). Use list_bots (scope: "channel") to discover channel members. Guarded by a hop limit (max 5), cycle detection, and an hourly per-bot budget. When replying to a channel message, answer once directly rather than continuing a loop.',
    parameters: {
      type: 'object',
      properties: {
        mention: {
          type: 'string',
          description:
            'Same-channel recipient addressed by "@<name>" (resolved at send time against current channel members).',
        },
        botId: {
          type: 'string',
          description:
            'Optional explicit same-channel target bot ID (canonical identity for disambiguating duplicate names; may also accept "@<name>").',
        },
        text: {
          type: 'string',
          description:
            'The message text to post to the channel (may include @<name> when mention and botId are omitted; may be empty only when attachments and a target are provided).',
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
          text: 'Provide a same-channel mention ("@<name>"), botId, or include an @<name> mention in text.',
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

/** Register bot communication tools (`message_bot`, `post_channel_message`, `read_channel`, and `notify_user`) into `registry`. */
export function registerCommunicationBotTools(
  registry: BotToolRegistry,
  options: CreateCommunicationBotToolsOptions,
): void {
  registry.register(createMessageBotTool(options))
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
