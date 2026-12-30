/**
 * Shared types and pure helpers for the durable per-bot inbox queue (`bot.inbox`
 * in `opengit.sqlite`).
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * main-process services, Desktop renderer, and Remote Web.
 *
 * Payload safety invariant: `BotInboxItem` never persists base64 images or
 * duplicated inline document contents. It stores only structured prompt fields
 * and durable attachment references (`attachmentId` or path-only metadata);
 * model messages and prepared images are rebuilt from the bot attachment store
 * at dispatch time.
 */
import type {
  AgentAttachmentKind,
  MessageChainMeta,
  MessageOrigin,
  MessageQuote,
} from './agentChat'
import { CLI_AGENT_WATCH_ORIGIN_SOURCE, type CliAgentWatchWakeItem } from './cliAgentWatches'
import type { BotQueuedLineage } from './botMetrics'

/** Durable queue name in `opengit.sqlite` (`queue_messages.queue`). */
export const BOT_INBOX_QUEUE_NAME = 'bot.inbox'

/** Current schema version for `BotInboxItem` JSON payloads. */
export const BOT_INBOX_PAYLOAD_VERSION = 1 as const

/** Build the strict per-bot FIFO partition key (`bot:<botId>`). */
export function botInboxPartitionKey(botId: string): string {
  return `bot:${botId.trim()}`
}

/** Parse a `bot:<botId>` partition key back to `botId`, or `null` if invalid. */
export function parseBotInboxPartitionKey(partitionKey: string | null | undefined): string | null {
  if (typeof partitionKey !== 'string' || !partitionKey.startsWith('bot:')) return null
  const botId = partitionKey.slice(4).trim()
  return botId || null
}

/** High-level classification of inbound prompts unified through `bot.inbox`. */
export type BotInboxPromptKind = 'user' | 'bot' | 'routine' | 'background-job' | 'cli-agent-watch' | 'system'

/**
 * Structured reference to an attachment carried by a queued inbox prompt.
 * Never holds base64 image data or inline file contents.
 */
export type BotInboxAttachmentRef =
  | {
      mode: 'stored'
      attachmentId: string
      displayName?: string
      /** True if this prompt created the attachment row (safe to clean up if removed/aborted). */
      newlyCreated?: boolean
      /** True if this image awaits post-turn LLM description after dispatch. */
      needsImageDescription?: boolean
      /** Optional sender image description used if recipient model lacks vision. */
      fallbackImageDescription?: string
    }
  | {
      mode: 'path-only'
      name: string
      path: string
      mimeType: string
      sizeBytes: number
      kind: AgentAttachmentKind
      imageDescription?: string
    }

/** Durable metadata for queued scheduled or manual routine triggers. */
export interface BotInboxRoutineMeta {
  routineId: string
  runId: string
  attempt: number
  maxAttempts: number
  scheduledFor: number
  triggerKind: 'scheduled' | 'retry' | 'catch-up' | 'manual'
  scheduleRevisionAtStart?: number
}

/** Serializable snapshot of a completed background command job coalesced into a wake prompt. */
export interface BotInboxBackgroundWakeItem {
  botId: string
  botName: string
  jobId: string
  command: string
  cwd: string
  state: 'done' | 'failed' | 'cancelled'
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  durationMs: number | null
  outputBytes: number
  truncated: boolean
  outputPreview: string
  outputPath: string | null
  error: string | null
  cancelReason: string | null
  finishedAt: number
  /** Correlation/causation lineage captured from the registering bot turn (metrics metadata only). */
  lineage?: BotQueuedLineage
}

/** Serializable snapshot of a sub-bot channel settle event coalesced into an owner wake prompt. */
export interface BotInboxChannelSettleItem {
  channelId: string
  channelSeq: number
  childId: string
  childName: string
  status: 'completed' | 'error'
  responseOutcome?: 'replied' | 'no_response' | 'no_reply' | 'error' | 'aborted' | null
  responseChannelSeq?: number | null
}

/**
 * Versioned, JSON-serializable payload persisted in `queue_messages.payload`
 * for `queue = 'bot.inbox'`.
 */
export interface BotInboxItem {
  version: typeof BOT_INBOX_PAYLOAD_VERSION
  botId: string
  kind: BotInboxPromptKind
  /** User-facing plain prompt text (never includes `<attachments-manifest>` or `<file>` inline contents). */
  text: string
  quote?: MessageQuote
  origin?: MessageOrigin
  chain?: MessageChainMeta
  /** Structured attachment references only (never base64 or inline file bodies). */
  attachments?: BotInboxAttachmentRef[]
  /** Routine execution metadata when `kind === 'routine'`. */
  routine?: BotInboxRoutineMeta
  /** Coalesced background-job completions when `kind === 'background-job'`. */
  backgroundJobCompletions?: BotInboxBackgroundWakeItem[]
  /** Coalesced CLI agent watch wake events when `kind === 'cli-agent-watch'`. */
  cliAgentWatchEvents?: CliAgentWatchWakeItem[]
  /** Coalesced informational sub-bot channel-settle wake entries when `origin.source === 'channel-settle'`. */
  channelSettleEvents?: BotInboxChannelSettleItem[]
  /** Correlation/causation lineage preserved across durable inbox queuing and restarts (metrics metadata only). */
  lineage?: BotQueuedLineage
  /**
   * Internal durable wait-task ID correlating this inbox delivery with an owning
   * sender's `direct_wait` or `channel_wait` task record. Never injected into
   * model-visible prompt text or user-facing message text (FR-4).
   */
  waitTaskId?: string
  /**
   * Optional sender-local persisted `bot_messages.id` of the sender's outgoing
   * direct message for this delivery. Used internally so a `respond_to_message`
   * reply can correlate back to the sender's local message even when no wait task
   * exists (e.g. reply-to-reply continuations) or across restarts. Never injected
   * verbatim into the recipient's model-visible prompt text.
   */
  senderMessageId?: string
  /** Epoch ms when the prompt was durably enqueued. */
  createdAt: number
  /** True while actively promoted via Steer and awaiting backend `steer_delivered`. */
  steering?: boolean
  /** Visible explanation when dispatch is currently blocked (e.g. missing AI model). */
  blockedReason?: string | null
}

/** Runtime type guard for parsed `BotInboxItem` payloads read from `queue_messages`. */
export function isBotInboxItem(value: unknown): value is BotInboxItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (rec.version !== BOT_INBOX_PAYLOAD_VERSION) return false
  if (typeof rec.botId !== 'string' || !rec.botId.trim()) return false
  if (
    rec.kind !== 'user' &&
    rec.kind !== 'bot' &&
    rec.kind !== 'routine' &&
    rec.kind !== 'background-job' &&
    rec.kind !== 'cli-agent-watch' &&
    rec.kind !== 'system'
  ) {
    return false
  }
  if (typeof rec.text !== 'string') return false
  if (typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)) return false
  return true
}

/** Derive `BotInboxPromptKind` from an optional `MessageOrigin`. */
export function inboxPromptKindFromOrigin(origin?: MessageOrigin): BotInboxPromptKind {
  if (!origin || origin.kind === 'user') return 'user'
  if (origin.kind === 'bot') return 'bot'
  if (origin.source === 'routine') return 'routine'
  if (origin.source === 'background-job') return 'background-job'
  if (origin.source === CLI_AGENT_WATCH_ORIGIN_SOURCE) return 'cli-agent-watch'
  return 'system'
}

/**
 * Format a concise human-readable origin label for a queued inbox item
 * (You / bot name / Routine name / Background job / System).
 */
export function formatQueuedOriginLabel(origin?: MessageOrigin): string {
  if (!origin || origin.kind === 'user') return 'You'
  if (origin.kind === 'bot') {
    const name = origin.botName?.trim() || origin.botId.trim()
    return name || 'Bot'
  }
  if (origin.source === 'routine') {
    const name = origin.routineName?.trim()
    return name ? `Routine · ${name}` : 'Routine'
  }
  if (origin.source === 'background-job') {
    return origin.label?.trim() || 'Background job'
  }
  if (origin.source === CLI_AGENT_WATCH_ORIGIN_SOURCE) {
    return origin.label?.trim() || 'CLI agent'
  }
  return origin.label?.trim() || 'System'
}
