/**
 * Bot-to-bot communication platform: loop-prevention guards (hop depth cap,
 * directed-edge cycle detection, and rolling hourly per-bot call/token budgets)
 * and the `message_bot` tool registered under `BotToolRegistry`'s
 * `'communication'` category.
 */
import { randomUUID } from 'node:crypto'
import { toolSummary, type BotNotificationPushSummary, type MessageChainMeta } from '../shared/agentChat'
import {
  BOT_NOTIFICATION_MESSAGE_MAX_CHARS,
  BOT_NOTIFICATION_TITLE_MAX_CHARS,
  DEFAULT_BOT_BUDGET_WINDOW_MS,
  DEFAULT_BOT_HOURLY_CALL_BUDGET,
  DEFAULT_BOT_HOURLY_TOKEN_BUDGET,
  DEFAULT_BOT_MESSAGE_MAX_HOPS,
  formatBotNotificationPreview,
  validateBotUserNotificationInput,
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
      attachmentCount?: number
      attachmentNames?: string[]
    }
  | {
      ok: false
      code: BotCommunicationRefusalCode | 'not_found' | 'invalid_args' | 'no_model' | 'access_denied'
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
  }) => Promise<DispatchBotMessageResult>
  notifyUser?: (input: {
    botId: string
    title?: string
    message: string
    push?: boolean
  }) => Promise<DeliverUserNotificationResult>
}

export const BOT_COMMUNICATION_TOOL_NAMES: readonly string[] = ['message_bot', 'notify_user']

/** Build the `message_bot(botId, text, attachments?)` tool registered under category `'communication'`. */
export function createMessageBotTool(options: CreateCommunicationBotToolsOptions): BotTool {
  return {
    name: 'message_bot',
    label: 'Message bot',
    category: 'communication',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Send a message (with optional file attachments) to another bot and wake it to run headless',
    description:
      'Send a message (and optionally 1–20 file attachments) to another bot by its botId when collaboration is needed, recording the message with origin attribution in the target bot’s transcript and waking it to run headless. Each attachment specifies exactly one of attachmentId (from your own store) or path (absolute or relative to your home folder), optional name override, and store boolean (default true copies into the recipient’s durable Attachments store with dedupe; false delivers a path-only reference). Use list_bots (scope: "peers" or "all") to discover bots you can message; sub-bots may only message their own descendants. Guarded by a hop limit (max 5), cycle detection, and an hourly per-bot budget. When replying to a bot-origin message, answer once directly rather than continuing a loop.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description: 'The ID of the target bot to message (discoverable via list_bots).',
        },
        text: {
          type: 'string',
          description: 'The message text to send to the target bot (may be empty only when attachments are provided).',
        },
        attachments: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ATTACHMENTS,
          description:
            'Optional 1–20 attachments resolved on the recipient side (each with attachmentId XOR path, optional name, and store default true).',
          items: {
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
          },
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
      const targetBotId = typeof params.botId === 'string' ? params.botId.trim() : ''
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
      if (!targetBotId || (!text && (!attachments || attachments.length === 0))) {
        return {
          text: 'Provide a non-empty target botId and message text (or attachments).',
          details: { delivered: false, code: 'invalid_args' },
          isError: true,
        }
      }

      const result = await options.dispatchMessage({
        senderBotId: ctx.botId,
        targetBotId,
        text,
        ...(attachments?.length ? { attachments } : {}),
      })

      if (!result.ok) {
        return {
          text: result.reason,
          details: { delivered: false, code: result.code, reason: result.reason },
          isError: true,
        }
      }

      const deliveryMode = result.queued ? 'queued behind its active run' : 'delivered and woke the target bot'
      const attNote =
        result.attachmentCount && result.attachmentCount > 0
          ? ` with ${result.attachmentCount} ${result.attachmentCount === 1 ? 'attachment' : 'attachments'}`
          : ''
      return {
        text: `Message${attNote} ${deliveryMode} for "${result.targetBotName}" (${result.targetBotId}, hop ${result.chain.hops}, chain ${result.chain.chainId}).`,
        details: {
          delivered: true,
          targetBotId: result.targetBotId,
          targetBotName: result.targetBotName,
          chain: result.chain,
          queued: result.queued,
          ...(result.messageId ? { messageId: result.messageId } : {}),
          ...(result.attachmentCount !== undefined ? { attachmentCount: result.attachmentCount } : {}),
          ...(result.attachmentNames ? { attachmentNames: result.attachmentNames } : {}),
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
      'Send a durable, user-visible notification card into this bot’s own chat window, the Desktop notification bell (plus an OS alert when system notifications are enabled and this chat is not open), and enrolled Remote Web push devices (when push is not false and at least one device is subscribed). Sends as the calling bot’s identity without messaging or waking other bots and without starting a new turn. Pass push: false for quiet chat/desktop-only notifications. Use this to notify the logged-in user directly; use message_bot to message another bot instead.',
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

/** Register bot communication tools (`message_bot` and, when configured, `notify_user`) into `registry`. */
export function registerCommunicationBotTools(
  registry: BotToolRegistry,
  options: CreateCommunicationBotToolsOptions,
): void {
  registry.register(createMessageBotTool(options))
  if (options.notifyUser) {
    registry.register(createNotifyUserTool({ notifyUser: options.notifyUser }))
  }
}
