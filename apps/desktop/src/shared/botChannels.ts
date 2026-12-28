/**
 * Flat, event-sourced Bot Channels: shared types, mention resolution,
 * rename-safe projection, and event filtering helpers.
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * main-process services, Desktop renderer, and Remote Web.
 */
import type { AgentAttachmentKind } from './agentChat'
import type { BotActiveTasksSummary } from './botTasks'

/** V1 event types persisted in `bot_channel_events` per top-level bot channel. */
export const BOT_CHANNEL_EVENT_TYPES = [
  'channel.created',
  'bot.joined',
  'bot.left',
  'bot.renamed',
  'message.posted',
  'bot.turn.settled',
] as const

export type BotChannelEventType = (typeof BOT_CHANNEL_EVENT_TYPES)[number]

const BOT_CHANNEL_EVENT_TYPE_SET: ReadonlySet<string> = new Set(BOT_CHANNEL_EVENT_TYPES)

export function isValidBotChannelEventType(value: unknown): value is BotChannelEventType {
  return typeof value === 'string' && BOT_CHANNEL_EVENT_TYPE_SET.has(value)
}

/** UI filter category for channel event streams. */
export type BotChannelEventFilter = 'all' | 'messages' | 'lifecycle'

export const BOT_CHANNEL_MESSAGE_EVENT_TYPES: readonly BotChannelEventType[] = ['message.posted']
export const BOT_CHANNEL_LIFECYCLE_EVENT_TYPES: readonly BotChannelEventType[] = [
  'channel.created',
  'bot.joined',
  'bot.left',
  'bot.renamed',
  'bot.turn.settled',
]

/** Default and maximum page sizes for bot `read_channel` and UI channel pagination. */
export const BOT_CHANNEL_READ_DEFAULT_LIMIT = 50
export const BOT_CHANNEL_READ_MAX_LIMIT = 100
export const BOT_CHANNEL_UI_DEFAULT_LIMIT = 50
export const BOT_CHANNEL_UI_MAX_LIMIT = 200

export function clampChannelReadLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_CHANNEL_READ_DEFAULT_LIMIT
  }
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  if (rounded > BOT_CHANNEL_READ_MAX_LIMIT) return BOT_CHANNEL_READ_MAX_LIMIT
  return rounded
}

export function clampChannelUiLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_CHANNEL_UI_DEFAULT_LIMIT
  }
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  if (rounded > BOT_CHANNEL_UI_MAX_LIMIT) return BOT_CHANNEL_UI_MAX_LIMIT
  return rounded
}

/** Structured rename-safe mention stored inside `message.posted` channel events. */
export interface BotChannelMention {
  botId: string
  nameAtSend: string
}

/** Attachment metadata carried in a `message.posted` channel event (never inline file bodies). */
export interface BotChannelAttachmentMeta {
  name: string
  kind?: AgentAttachmentKind
  attachmentId?: string
}

export interface ChannelCreatedPayload {
  ownerBotId: string
  ownerName: string
}

export interface BotJoinedPayload {
  botId: string
  botName: string
  role: 'owner' | 'sub-bot'
  migrated?: boolean
}

export interface BotLeftPayload {
  botId: string
  botName: string
  reason: 'deleted' | 'removed'
}

export interface BotRenamedPayload {
  botId: string
  previousName: string
  newName: string
}

export interface ChannelMessagePostedPayload {
  senderBotId: string
  senderNameAtSend: string
  recipientBotId: string
  /** V1: always one recipient mention (`[{ botId, nameAtSend }]`). */
  mentions: BotChannelMention[]
  text: string
  attachments?: BotChannelAttachmentMeta[]
  sourceMessageId?: number | string | null
  sourceTurnId?: string | null
  chainId?: string | null
  hops?: number | null
}

export interface BotTurnSettledPayload {
  botId: string
  botNameAtSend: string
  parentBotId: string
  status: 'completed' | 'error'
  summary: string
  error?: string | null
  sourceMessageId?: number | string | null
  sourceTurnId?: string | null
}

export interface BotChannelPayloadMap {
  'channel.created': ChannelCreatedPayload
  'bot.joined': BotJoinedPayload
  'bot.left': BotLeftPayload
  'bot.renamed': BotRenamedPayload
  'message.posted': ChannelMessagePostedPayload
  'bot.turn.settled': BotTurnSettledPayload
}

export type BotChannelEventPayload = BotChannelPayloadMap[BotChannelEventType]

/** Immutable append-only channel stream event persisted in `bot_channel_events`. */
export type BotChannelEvent =
  | {
      channelId: string
      seq: number
      type: 'channel.created'
      actorBotId: string
      payload: ChannelCreatedPayload
      at: number
    }
  | {
      channelId: string
      seq: number
      type: 'bot.joined'
      actorBotId: string
      payload: BotJoinedPayload
      at: number
    }
  | {
      channelId: string
      seq: number
      type: 'bot.left'
      actorBotId: string
      payload: BotLeftPayload
      at: number
    }
  | {
      channelId: string
      seq: number
      type: 'bot.renamed'
      actorBotId: string
      payload: BotRenamedPayload
      at: number
    }
  | {
      channelId: string
      seq: number
      type: 'message.posted'
      actorBotId: string
      payload: ChannelMessagePostedPayload
      at: number
    }
  | {
      channelId: string
      seq: number
      type: 'bot.turn.settled'
      actorBotId: string
      payload: BotTurnSettledPayload
      at: number
    }

/** Persisted per-bot high-water mark cursor into a channel stream. */
export interface BotChannelCursor {
  channelId: string
  botId: string
  lastSeenSeq: number
  updatedAt: number
}

/** Result returned by atomic `consumeChannelEvents` / `read_channel`. */
export interface BotChannelReadBatch {
  channelId: string
  botId: string
  events: BotChannelEvent[]
  previousHighWaterMark: number
  highWaterMark: number
  latestSeq: number
  hasMore: boolean
}

/** Lightweight channel summary embedded on top-level `BotSummary` rows. */
export interface BotChannelSummary {
  channelId: string
  subBotCount: number
  activeSubBotCount: number
  latestSeq: number
  latestEventAt: number | null
  latestEventType: BotChannelEventType | null
  latestEventPreview: string | null
}

/** Query options for reading a root bot's channel stream in Desktop UI. */
export interface BotChannelQueryOptions {
  /** Return events strictly older than `beforeSeq` (newest page when omitted). */
  beforeSeq?: number
  /** Case-insensitive search filter over event text, summaries, and participant names. */
  query?: string
  /** Filter by event category (`all` | `messages` | `lifecycle`). */
  filter?: BotChannelEventFilter
  /** Bounded page size (default 50, max 200). */
  limit?: number
}

/** Participant entry displayed in the Channel view participant strip/list. */
export interface BotChannelParticipant {
  botId: string
  name: string
  role: 'owner' | 'sub-bot'
  status: 'active' | 'waiting' | 'idle' | 'left'
  busy: boolean
  compacting: boolean
  waitingApproval: boolean
  queuedCount: number
  /** Active non-terminal task indicator summary for this participant, when any. */
  activeTasks?: BotActiveTasksSummary | null
  avatarKind: 'emoji' | 'image'
  avatarColor: string
  avatarEmoji: string
  avatarImageVersion: string | null
  /** High-water mark cursor for current members, or `null` if the bot has left/been deleted. */
  highWaterMark: number | null
  leftAt: number | null
}

/** Full paginated Channel view payload returned by `bots.getChannel`. */
export interface BotChannelDetail {
  channelId: string
  ownerBotId: string
  participants: BotChannelParticipant[]
  events: BotChannelEvent[]
  hasMore: boolean
  oldestSeq: number | null
  newestSeq: number | null
  latestSeq: number
  totalEvents: number
}

/** Live broadcast payload for `bots:channel` / `bot.channel`. */
export interface BotChannelLiveEventPayload {
  channelId: string
  event: BotChannelEvent
  latestSeq: number
}

export interface BotChannelMemberRef {
  id: string
  name: string
  parentBotId: string | null
}

/**
 * Resolve the flat channel ID (root top-level bot ID) for `botId`, or `null` if unknown.
 * Walks `parentBotId` safely with cycle protection so callers work identically before or after flattening.
 */
export function resolveBotChannelId(
  botId: string,
  bots: ReadonlyArray<Pick<BotChannelMemberRef, 'id' | 'parentBotId'>>,
): string | null {
  if (!botId) return null
  const byId = new Map<string, Pick<BotChannelMemberRef, 'id' | 'parentBotId'>>()
  for (const bot of bots) byId.set(bot.id, bot)
  let current = byId.get(botId)
  if (!current) return null
  const visited = new Set<string>([current.id])
  while (current.parentBotId) {
    if (visited.has(current.parentBotId)) return current.id
    const parent = byId.get(current.parentBotId)
    if (!parent) return current.id
    visited.add(parent.id)
    current = parent
  }
  return current.id
}

/** Return true iff two distinct or identical existing bots belong to the same flat channel. */
export function areBotsInSameChannel(
  botAId: string,
  botBId: string,
  bots: ReadonlyArray<Pick<BotChannelMemberRef, 'id' | 'parentBotId'>>,
): boolean {
  const channelA = resolveBotChannelId(botAId, bots)
  if (!channelA) return false
  const channelB = resolveBotChannelId(botBId, bots)
  return channelB !== null && channelA === channelB
}

/** List all current members (owner + direct sub-bots) belonging to `channelId`. */
export function listChannelMembers<T extends Pick<BotChannelMemberRef, 'id' | 'parentBotId'>>(
  channelId: string,
  bots: ReadonlyArray<T>,
): T[] {
  return bots.filter((bot) => bot.id === channelId || bot.parentBotId === channelId)
}

export interface MentionCandidate {
  botId: string
  name: string
}

export type ResolveChannelMentionResult =
  | { ok: true; mention: BotChannelMention }
  | {
      ok: false
      code: 'invalid_mention' | 'unknown_mention' | 'ambiguous_mention' | 'self_mention' | 'multiple_recipients'
      reason: string
      candidates?: MentionCandidate[]
    }

function normalizeNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Resolve a single explicit mention string (e.g. `"@Docs Worker"` or `"Docs Worker"`)
 * against current channel members.
 *
 * - Rejects empty/invalid mentions.
 * - Rejects multiple `@` targets (v1 is one recipient per channel message; no fan-out).
 * - Rejects unknown names.
 * - Rejects ambiguous duplicate names with candidate `botId`s.
 * - Rejects self-mentions.
 */
export function resolveExplicitChannelMention(input: {
  rawMention: string
  senderBotId: string
  members: ReadonlyArray<Pick<BotChannelMemberRef, 'id' | 'name'>>
}): ResolveChannelMentionResult {
  const trimmed = input.rawMention.trim()
  if (!trimmed) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a non-empty @<name> mention or target botId.',
    }
  }

  // Strip a single leading "@" and optional enclosing double quotes.
  const withoutLeadingAt = trimmed.startsWith('@') ? trimmed.slice(1).trim() : trimmed
  const unquoted =
    withoutLeadingAt.startsWith('"') && withoutLeadingAt.endsWith('"') && withoutLeadingAt.length >= 2
      ? withoutLeadingAt.slice(1, -1).trim()
      : withoutLeadingAt

  if (!unquoted) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a non-empty @<name> mention.',
    }
  }

  // Detect obvious multi-mention strings like "@Alice @Bob" or "@Alice, @Bob".
  if (/(?:^|\s|,)@[^\s]/.test(unquoted)) {
    return {
      ok: false,
      code: 'multiple_recipients',
      reason:
        'Only one recipient is allowed per channel message in v1 (group/fan-out mentions are not supported).',
    }
  }

  const key = normalizeNameKey(unquoted)
  const matches = input.members.filter((m) => normalizeNameKey(m.name) === key)

  if (matches.length === 0) {
    return {
      ok: false,
      code: 'unknown_mention',
      reason: `Unknown channel member "@${unquoted}". Use list_bots to see current channel members.`,
    }
  }

  if (matches.length > 1) {
    const candidates: MentionCandidate[] = matches.map((m) => ({ botId: m.id, name: m.name }))
    const formatted = candidates.map((c) => `"${c.name}" (${c.botId})`).join(', ')
    return {
      ok: false,
      code: 'ambiguous_mention',
      reason: `Ambiguous mention "@${unquoted}" matches multiple channel members: ${formatted}. Disambiguate by passing the target's botId directly.`,
      candidates,
    }
  }

  const target = matches[0]
  if (target.id === input.senderBotId) {
    return {
      ok: false,
      code: 'self_mention',
      reason: `Self-mention is not allowed: "${target.name}" (${target.id}) cannot mention itself.`,
    }
  }

  return {
    ok: true,
    mention: { botId: target.id, nameAtSend: target.name },
  }
}

/**
 * Extract and resolve `@<name>` mentions from message text against current channel members.
 * Supports `@"Name With Spaces"`, multi-word member names matched longest-first, and `@SingleWord`.
 * Enforces v1 single-recipient, no-self-mention, unknown-name, and ambiguity rules.
 */
export function resolveChannelMentionFromText(input: {
  text: string
  senderBotId: string
  members: ReadonlyArray<Pick<BotChannelMemberRef, 'id' | 'name'>>
}): ResolveChannelMentionResult {
  const text = input.text
  if (!text.trim()) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a target botId, mention, or @<name> in message text.',
    }
  }

  // Unique normalized member names sorted longest-first so "@Docs Worker" matches before "@Docs".
  const uniqueNames = [...new Map(input.members.map((m) => [normalizeNameKey(m.name), m.name.trim()])).values()]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)

  const foundLabels: string[] = []
  let idx = 0
  while (idx < text.length) {
    const atPos = text.indexOf('@', idx)
    if (atPos < 0) break
    // Skip email-like patterns where "@" is immediately preceded by an alphanumeric/word char.
    if (atPos > 0 && /[\p{L}\p{N}_.+-]/u.test(text[atPos - 1])) {
      idx = atPos + 1
      continue
    }

    const after = text.slice(atPos + 1)
    if (!after || /^\s/.test(after)) {
      idx = atPos + 1
      continue
    }

    // 1. Quoted mention: @"Docs Worker"
    if (after.startsWith('"')) {
      const closeQuote = after.indexOf('"', 1)
      if (closeQuote > 1) {
        foundLabels.push(after.slice(1, closeQuote).trim())
        idx = atPos + 1 + closeQuote + 1
        continue
      }
    }

    // 2. Known channel member name matched longest-first at a boundary.
    let matchedKnown: string | null = null
    for (const candidateName of uniqueNames) {
      const pattern = new RegExp(`^${escapeRegex(candidateName)}(?=$|[\\s,.:;!?()\\[\\]{}"'])`, 'i')
      const m = pattern.exec(after)
      if (m) {
        matchedKnown = candidateName
        idx = atPos + 1 + m[0].length
        break
      }
    }
    if (matchedKnown) {
      foundLabels.push(matchedKnown)
      continue
    }

    // 3. Fallback single-token mention (to surface unknown names or multi-recipient fan-out).
    const tokenMatch = /^([^\s,.:;!?()[\]{}"']+)/.exec(after)
    if (tokenMatch) {
      foundLabels.push(tokenMatch[1])
      idx = atPos + 1 + tokenMatch[0].length
      continue
    }
    idx = atPos + 1
  }

  if (foundLabels.length === 0) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'No @<name> mention found. Specify botId, mention, or include @<name> in the message.',
    }
  }

  // Resolve each extracted label; reject if more than one distinct recipient is referenced.
  const distinctTargets = new Map<string, BotChannelMention>()
  for (const label of foundLabels) {
    const resolved = resolveExplicitChannelMention({
      rawMention: label,
      senderBotId: input.senderBotId,
      members: input.members,
    })
    if (!resolved.ok) return resolved
    distinctTargets.set(resolved.mention.botId, resolved.mention)
    if (distinctTargets.size > 1) {
      return {
        ok: false,
        code: 'multiple_recipients',
        reason:
          'Only one recipient is allowed per channel message in v1 (group/fan-out mentions are not supported).',
      }
    }
  }

  const [only] = distinctTargets.values()
  return { ok: true, mention: only }
}

/**
 * Resolve the current display name for a stored mention or actor, falling back to the
 * immutable snapshot captured when the event was persisted (rename-safe and delete-safe).
 */
export function resolveChannelDisplayName(
  botId: string,
  nameAtSend: string,
  currentNameById: ReadonlyMap<string, string>,
): string {
  const current = currentNameById.get(botId)?.trim()
  if (current) return current
  return nameAtSend.trim() || botId
}

/**
 * Project a `message.posted` event's text so `@<nameAtSend>` mentions render with the
 * recipient's current bot name (falling back to `nameAtSend` if deleted).
 * Never mutates the stored event.
 */
export function projectChannelMessageText(
  text: string,
  mentions: readonly BotChannelMention[],
  currentNameById: ReadonlyMap<string, string>,
): string {
  let projected = text
  for (const mention of mentions) {
    const displayName = resolveChannelDisplayName(mention.botId, mention.nameAtSend, currentNameById)
    if (!mention.nameAtSend || displayName === mention.nameAtSend) continue
    const quotedOld = new RegExp(`@"${escapeRegex(mention.nameAtSend)}"`, 'gi')
    const replacement = /\s/.test(displayName) ? `@"${displayName}"` : `@${displayName}`
    projected = projected.replace(quotedOld, replacement)
    const bareOld = new RegExp(
      `(^|[^\\p{L}\\p{N}_.+-])@${escapeRegex(mention.nameAtSend)}(?=$|[\\s,.:;!?()\\[\\]{}"'])`,
      'giu',
    )
    projected = projected.replace(bareOld, `$1@${displayName}`)
  }
  return projected
}

/** Return a single-line human summary for any channel event (for previews, search, and read_channel text). */
export function formatChannelEventSummary(
  event: BotChannelEvent,
  currentNameById: ReadonlyMap<string, string> = new Map(),
): string {
  switch (event.type) {
    case 'channel.created': {
      const owner = resolveChannelDisplayName(event.payload.ownerBotId, event.payload.ownerName, currentNameById)
      return `Channel created by ${owner}`
    }
    case 'bot.joined': {
      const name = resolveChannelDisplayName(event.payload.botId, event.payload.botName, currentNameById)
      return event.payload.role === 'owner' ? `${name} joined as owner` : `${name} joined the channel`
    }
    case 'bot.left': {
      const name = resolveChannelDisplayName(event.payload.botId, event.payload.botName, currentNameById)
      return `${name} left the channel (${event.payload.reason})`
    }
    case 'bot.renamed': {
      return `${event.payload.previousName} renamed to ${event.payload.newName}`
    }
    case 'message.posted': {
      const sender = resolveChannelDisplayName(
        event.payload.senderBotId,
        event.payload.senderNameAtSend,
        currentNameById,
      )
      const firstMention = event.payload.mentions[0]
      const recipient = firstMention
        ? resolveChannelDisplayName(firstMention.botId, firstMention.nameAtSend, currentNameById)
        : resolveChannelDisplayName(event.payload.recipientBotId, event.payload.recipientBotId, currentNameById)
      const body = projectChannelMessageText(event.payload.text, event.payload.mentions, currentNameById)
        .replace(/\s+/g, ' ')
        .trim()
      const preview = body.length > 140 ? `${body.slice(0, 139).trimEnd()}…` : body
      return `${sender} → @${recipient}: ${preview || '(attachment)'}`
    }
    case 'bot.turn.settled': {
      const name = resolveChannelDisplayName(event.payload.botId, event.payload.botNameAtSend, currentNameById)
      const body = (event.payload.summary || event.payload.error || '').replace(/\s+/g, ' ').trim()
      const preview = body.length > 140 ? `${body.slice(0, 139).trimEnd()}…` : body
      const verb = event.payload.status === 'error' ? 'ended with error' : 'settled'
      return preview ? `${name} ${verb}: ${preview}` : `${name} ${verb}`
    }
  }
}

/** Check whether a channel event matches a UI event category filter. */
export function matchesChannelEventFilter(
  event: Pick<BotChannelEvent, 'type'>,
  filter: BotChannelEventFilter = 'all',
): boolean {
  if (filter === 'all') return true
  if (filter === 'messages') return event.type === 'message.posted'
  return event.type !== 'message.posted'
}

/** Check whether a channel event matches a case-insensitive UI search query. */
export function matchesChannelEventSearch(
  event: BotChannelEvent,
  query: string,
  currentNameById: ReadonlyMap<string, string> = new Map(),
): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  const summary = formatChannelEventSummary(event, currentNameById).toLowerCase()
  if (summary.includes(needle)) return true
  if (event.type.toLowerCase().includes(needle)) return true
  if (event.actorBotId.toLowerCase().includes(needle)) return true
  switch (event.type) {
    case 'message.posted':
      return (
        event.payload.text.toLowerCase().includes(needle) ||
        event.payload.senderNameAtSend.toLowerCase().includes(needle) ||
        event.payload.mentions.some(
          (m) =>
            m.nameAtSend.toLowerCase().includes(needle) ||
            m.botId.toLowerCase().includes(needle) ||
            (currentNameById.get(m.botId)?.toLowerCase().includes(needle) ?? false),
        )
      )
    case 'bot.turn.settled':
      return (
        event.payload.summary.toLowerCase().includes(needle) ||
        (event.payload.error?.toLowerCase().includes(needle) ?? false) ||
        event.payload.botNameAtSend.toLowerCase().includes(needle)
      )
    case 'bot.renamed':
      return (
        event.payload.previousName.toLowerCase().includes(needle) ||
        event.payload.newName.toLowerCase().includes(needle)
      )
    case 'bot.joined':
    case 'bot.left':
      return event.payload.botName.toLowerCase().includes(needle)
    case 'channel.created':
      return event.payload.ownerName.toLowerCase().includes(needle)
  }
}
