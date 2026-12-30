/**
 * Flat, event-sourced Bot Channels: shared types, mention resolution,
 * rename-safe projection, and event filtering helpers.
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * main-process services, Desktop renderer, and Remote Web.
 */
import type { AgentAttachmentKind } from './agentChat'
import {
  deriveBotNameSlug,
  formatBotHandle,
  matchBotCandidatesByRef,
  parseBotTargetInput,
  resolveBotTarget,
  type BotHandleNode,
} from './botHandles'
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

/** Default maximum woken recipients per channel post (fan-out cap). */
export const DEFAULT_BOT_CHANNEL_MAX_FANOUT = 10

/** Bounded text budget defaults for `read_channel`, `get_channel_event`, and `search_channel`. */
export const BOT_CHANNEL_READ_BATCH_MAX_CHARS = 32_768
export const BOT_CHANNEL_EVENT_DEFAULT_MAX_CHARS = 16_384
export const BOT_CHANNEL_EVENT_MAX_CHARS = 65_536
export const BOT_CHANNEL_SEARCH_DEFAULT_LIMIT = 10
export const BOT_CHANNEL_SEARCH_MAX_LIMIT = 50
export const BOT_CHANNEL_REPLY_PREVIEW_MAX_CHARS = 200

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

export function clampChannelEventMaxChars(maxChars?: number): number {
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars)) {
    return BOT_CHANNEL_EVENT_DEFAULT_MAX_CHARS
  }
  const rounded = Math.floor(maxChars)
  if (rounded < 1) return 1
  if (rounded > BOT_CHANNEL_EVENT_MAX_CHARS) return BOT_CHANNEL_EVENT_MAX_CHARS
  return rounded
}

export function clampChannelSearchLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_CHANNEL_SEARCH_DEFAULT_LIMIT
  }
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  if (rounded > BOT_CHANNEL_SEARCH_MAX_LIMIT) return BOT_CHANNEL_SEARCH_MAX_LIMIT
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
  /** Legacy v1 single-recipient field — omitted on new v2 posts, kept optional for historical reads. */
  recipientBotId?: string | null
  /** Zero, one, or more deduplicated body `@handle` mentions preserving first-appearance order. */
  mentions: BotChannelMention[]
  /** Optional reply target referencing an existing `message.posted` event `seq` in the same channel. */
  replyToSeq?: number
  /** Immutable snapshot of the referenced event's author bot ID at send time. */
  replyToAuthorBotId?: string
  /** Immutable snapshot of the referenced event's author display name at send time. */
  replyToAuthorNameAtSend?: string
  /** Bounded preview excerpt of the referenced event at send time (pagination-safe). */
  replyToPreview?: string
  text: string
  /** Metadata-only attachments (`name`, `kind`; no recipient-specific `attachmentId` on new posts). */
  attachments?: BotChannelAttachmentMeta[]
  sourceMessageId?: number | string | null
  sourceTurnId?: string | null
  chainId?: string | null
  hops?: number | null
}

/** Structured lifecycle response outcome recorded on `bot.turn.settled` channel events. */
export type ChannelTurnResponseOutcome = 'replied' | 'no_response' | 'no_reply' | 'error' | 'aborted'

export interface BotTurnSettledPayload {
  botId: string
  botNameAtSend: string
  parentBotId: string
  status: 'completed' | 'error'
  /** Concise lifecycle/status/error metadata only — never private final assistant text. */
  summary: string
  error?: string | null
  responseOutcome?: ChannelTurnResponseOutcome | null
  responseChannelSeq?: number | null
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

/** Partitioned participant roster view model for Desktop and Remote Web Channel views. */
export interface ChannelRosterParticipantsResult<
  T extends Pick<BotChannelParticipant, 'status'> = BotChannelParticipant,
> {
  visibleParticipants: T[]
  liveParticipants: T[]
  deletedParticipants: T[]
  liveCount: number
  deletedCount: number
  hasDeleted: boolean
}

/**
 * Partition channel participants into live (`status !== 'left'`) and deleted/left
 * (`status === 'left'`) entries without mutating the input array, preserving relative
 * order within each partition. Hides left participants by default and appends them
 * after live participants when `options?.showDeleted` is true.
 */
export function selectChannelRosterParticipants<
  T extends Pick<BotChannelParticipant, 'status'>,
>(
  participants: readonly T[],
  options?: { showDeleted?: boolean },
): ChannelRosterParticipantsResult<T> {
  const liveParticipants: T[] = []
  const deletedParticipants: T[] = []
  for (const participant of participants) {
    if (participant.status === 'left') {
      deletedParticipants.push(participant)
    } else {
      liveParticipants.push(participant)
    }
  }
  const visibleParticipants = options?.showDeleted
    ? [...liveParticipants, ...deletedParticipants]
    : [...liveParticipants]
  return {
    visibleParticipants,
    liveParticipants,
    deletedParticipants,
    liveCount: liveParticipants.length,
    deletedCount: deletedParticipants.length,
    hasDeleted: deletedParticipants.length > 0,
  }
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
  handle?: string
}

export type ResolveChannelMentionResult =
  | { ok: true; mention: BotChannelMention }
  | {
      ok: false
      code:
        | 'invalid_mention'
        | 'unknown_mention'
        | 'ambiguous_mention'
        | 'self_mention'
        | 'multiple_recipients'
        | 'access_denied'
      reason: string
      candidates?: MentionCandidate[]
      /** Set when an extracted mention did not match any channel member (for scoped visible-set hints). */
      unresolvedLabel?: string
    }

function normalizeNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface MarkdownTextSegment {
  text: string
  isCode: boolean
}

/**
 * Split Markdown text into non-code and code segments (fenced ``` / ~~~ blocks and inline
 * backtick code spans) so mention extraction and rename projection never corrupt code.
 */
function splitMarkdownCodeSegments(text: string): MarkdownTextSegment[] {
  const segments: MarkdownTextSegment[] = []
  let plainStart = 0
  let i = 0
  const len = text.length

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      segments.push({ text: text.slice(plainStart, end), isCode: false })
    }
  }

  while (i < len) {
    const atLineStart = i === 0 || text[i - 1] === '\n'
    // 1. Fenced code block (``` or ~~~) at start of line (allowing up to 3 leading spaces).
    if (atLineStart) {
      let lead = i
      let spaces = 0
      while (lead < len && text[lead] === ' ' && spaces < 3) {
        lead++
        spaces++
      }
      const ch = text[lead]
      if (ch === '`' || ch === '~') {
        let fenceEnd = lead
        while (fenceEnd < len && text[fenceEnd] === ch) fenceEnd++
        const fenceLen = fenceEnd - lead
        if (fenceLen >= 3) {
          // Find opening line end.
          let lineEnd = text.indexOf('\n', fenceEnd)
          if (lineEnd < 0) lineEnd = len
          else lineEnd += 1

          // Find matching closing fence at start of a subsequent line.
          let scan = lineEnd
          let closeEnd = len
          while (scan < len) {
            let nextNl = text.indexOf('\n', scan)
            const curLineEnd = nextNl < 0 ? len : nextNl
            const line = text.slice(scan, curLineEnd)
            const trimmedLine = line.replace(/^ {0,3}/, '')
            if (
              trimmedLine.startsWith(ch.repeat(fenceLen)) &&
              new RegExp(`^${escapeRegex(ch)}{${fenceLen},}[ \\t\\r]*$`).test(trimmedLine)
            ) {
              closeEnd = nextNl < 0 ? len : nextNl + 1
              break
            }
            if (nextNl < 0) break
            scan = nextNl + 1
          }

          flushPlain(i)
          segments.push({ text: text.slice(i, closeEnd), isCode: true })
          i = closeEnd
          plainStart = closeEnd
          continue
        }
      }
    }

    // 2. Inline backtick code span (matched by an identical run of backticks).
    if (text[i] === '`') {
      let tickEnd = i
      while (tickEnd < len && text[tickEnd] === '`') tickEnd++
      const tickCount = tickEnd - i
      // Search for matching exact-length closing backtick run.
      let search = tickEnd
      let matchedEnd = -1
      while (search < len) {
        const nextTick = text.indexOf('`', search)
        if (nextTick < 0) break
        let closeRunEnd = nextTick
        while (closeRunEnd < len && text[closeRunEnd] === '`') closeRunEnd++
        if (closeRunEnd - nextTick === tickCount) {
          matchedEnd = closeRunEnd
          break
        }
        search = closeRunEnd
      }
      if (matchedEnd > 0) {
        flushPlain(i)
        segments.push({ text: text.slice(i, matchedEnd), isCode: true })
        i = matchedEnd
        plainStart = matchedEnd
        continue
      }
      i = tickEnd
      continue
    }

    i++
  }

  flushPlain(len)
  return segments
}

/**
 * Resolve a single explicit channel mention (e.g. `"@mottled-crab"`, `"@docs-worker"`,
 * `"@Docs Worker"`, `"@\"Docs Worker\""`, or bare ID/slug/name) against current channel members.
 *
 * Precedence:
 * 1. Exact canonical bot ID match (case-insensitive)
 * 2. Current name slug match (`slug(name)`, case-insensitive + NFKD)
 * 3. Normalized display name match (preserving `@"Name With Spaces"` and case-insensitive names)
 *
 * Enforces v1 single-recipient, no-self-mention, unknown-member, and ambiguity rules.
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
      reason: 'Provide a non-empty @<handle> or @<name> mention or target botId.',
    }
  }

  // Strip at most ONE leading "@" and optional enclosing double quotes.
  const withoutLeadingAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
  if (!withoutLeadingAt || !withoutLeadingAt.trim()) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a non-empty @<handle> or @<name> mention.',
    }
  }

  // Detect multi-mention strings like "@Alice @Bob" or "@Alice, @Bob" (but allow "@@" to fail cleanly as unknown).
  const candidateBody = withoutLeadingAt.trim()
  const isQuoted =
    candidateBody.startsWith('"') && candidateBody.endsWith('"') && candidateBody.length >= 2
  const unquoted = isQuoted ? candidateBody.slice(1, -1).trim() : candidateBody

  if (!unquoted) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a non-empty @<handle> or @<name> mention.',
    }
  }

  if (!isQuoted && /(?:^|\s|,)@[^\s]/.test(unquoted) && !candidateBody.startsWith('@')) {
    return {
      ok: false,
      code: 'multiple_recipients',
      reason:
        'Only one recipient is allowed per channel message in v1 (group/fan-out mentions are not supported).',
    }
  }

  const parsed = parseBotTargetInput(isQuoted ? unquoted : trimmed)
  if (!parsed.ok) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a non-empty @<handle> or @<name> mention.',
    }
  }

  const senderMember = input.members.find((m) => m.id === input.senderBotId)
  if (senderMember && senderMember.id.toLowerCase() === parsed.value.normalizedLower) {
    return {
      ok: false,
      code: 'self_mention',
      reason: `Self-mention is not allowed: "${senderMember.name || senderMember.id}" (${formatBotHandle(senderMember.id)}) cannot mention itself.`,
    }
  }

  const nonSelfNodes: BotHandleNode[] = input.members
    .filter((m) => m.id !== input.senderBotId)
    .map((m) => ({
      id: m.id,
      name: m.name,
      parentBotId: null,
    }))
  const matched = matchBotCandidatesByRef(parsed.value, nonSelfNodes, { allowDisplayName: true })

  if (matched.status === 'matched') {
    const target = matched.bot
    return {
      ok: true,
      mention: { botId: target.id, nameAtSend: target.name || target.id },
    }
  }

  if (matched.status === 'ambiguous') {
    const candidates: MentionCandidate[] = matched.matches.map((m) => ({
      botId: m.id,
      name: m.name || m.id,
      handle: formatBotHandle(m.id),
    }))
    const formatted = candidates.map((c) => `"${c.name}" (${c.handle})`).join(', ')
    const exampleHandle = candidates[0]?.handle ?? '@<id>'
    return {
      ok: false,
      code: 'ambiguous_mention',
      reason: `Ambiguous mention "@${unquoted}" matches multiple channel members: ${formatted}. Disambiguate using a stable handle (e.g. ${exampleHandle}).`,
      candidates,
    }
  }

  if (senderMember) {
    const selfNode: BotHandleNode = {
      id: senderMember.id,
      name: senderMember.name,
      parentBotId: null,
    }
    const selfMatch = matchBotCandidatesByRef(parsed.value, [selfNode], { allowDisplayName: true })
    if (selfMatch.status === 'matched') {
      return {
        ok: false,
        code: 'self_mention',
        reason: `Self-mention is not allowed: "${senderMember.name || senderMember.id}" (${formatBotHandle(senderMember.id)}) cannot mention itself.`,
      }
    }
  }

  return {
    ok: false,
    code: 'unknown_mention',
    reason: `Unknown channel member "@${unquoted}". Use list_bots (scope: "channel") to see current channel members, or wrap literal @tokens in backticks (e.g. \`@${unquoted}\`).`,
    unresolvedLabel: unquoted,
  }
}

/**
 * Extract raw `@...` mention labels from message text against current channel members.
 *
 * - Skips Markdown inline code spans and fenced code blocks.
 * - Skips email-like patterns and double-`@` prefixes.
 * - Matches quoted `@"Name With Spaces"` and longest-first known member IDs, name slugs,
 *   and display names at boundaries (treating `-` as a non-boundary character so `@qa-helper`
 *   never partially matches `QA`), with single-token fallback for unknown mentions.
 */
export function extractChannelMentionTokens(
  text: string,
  members: ReadonlyArray<Pick<BotChannelMemberRef, 'id' | 'name'>>,
): string[] {
  if (!text.trim()) return []

  const candidateTokensMap = new Map<string, string>()
  for (const m of members) {
    const idTrimmed = m.id.trim()
    if (idTrimmed) {
      candidateTokensMap.set(idTrimmed.toLowerCase(), idTrimmed)
    }
    const nameSlug = deriveBotNameSlug(m.name)
    if (nameSlug) {
      candidateTokensMap.set(nameSlug, nameSlug)
    }
    const nameTrimmed = m.name.trim()
    if (nameTrimmed) {
      candidateTokensMap.set(normalizeNameKey(nameTrimmed), nameTrimmed)
    }
  }
  const uniqueTokens = [...candidateTokensMap.values()].filter(Boolean).sort((a, b) => b.length - a.length)

  const foundLabels: string[] = []
  const segments = splitMarkdownCodeSegments(text)

  for (const seg of segments) {
    if (seg.isCode) continue
    const segText = seg.text
    let idx = 0
    while (idx < segText.length) {
      const atPos = segText.indexOf('@', idx)
      if (atPos < 0) break
      // Skip email-like patterns and double-`@` where "@" is immediately preceded by word/email/@ chars.
      if (atPos > 0 && /[\p{L}\p{N}_.+@-]/u.test(segText[atPos - 1])) {
        idx = atPos + 1
        continue
      }

      const after = segText.slice(atPos + 1)
      if (!after || /^\s/.test(after) || after.startsWith('@')) {
        idx = atPos + 1
        continue
      }

      // 1. Quoted mention: @"Docs Worker"
      if (after.startsWith('"')) {
        const closeQuote = after.indexOf('"', 1)
        if (closeQuote > 1) {
          foundLabels.push(`"${after.slice(1, closeQuote).trim()}"`)
          idx = atPos + 1 + closeQuote + 1
          continue
        }
      }

      // 2. Known channel member ID, name slug, or display name matched longest-first at a boundary.
      // Note: `-` is intentionally NOT in the boundary class so `@qa-helper` never partially matches `QA`.
      let matchedKnown: string | null = null
      for (const candidateToken of uniqueTokens) {
        const pattern = new RegExp(`^${escapeRegex(candidateToken)}(?=$|[\\s,.:;!?()\\[\\]{}<>"'])`, 'i')
        const m = pattern.exec(after)
        if (m) {
          matchedKnown = candidateToken
          idx = atPos + 1 + m[0].length
          break
        }
      }
      if (matchedKnown) {
        foundLabels.push(matchedKnown)
        continue
      }

      // 3. Fallback single-token mention (preserving `-` so `@qa-helper` extracts intact).
      const tokenMatch = /^([^\s,.:;!?()[\]{}<>"']+)/.exec(after)
      if (tokenMatch) {
        foundLabels.push(tokenMatch[1])
        idx = atPos + 1 + tokenMatch[0].length
        continue
      }
      idx = atPos + 1
    }
  }

  return foundLabels
}

export type ResolveChannelMentionsErrorCode =
  | 'not_found'
  | 'invalid_args'
  | 'self_message'
  | 'access_denied'
  | 'unknown_mention'
  | 'ambiguous_mention'

export type ResolveChannelMentionsResult<T extends BotChannelMemberRef = BotChannelMemberRef> =
  | {
      ok: true
      channelId: string
      mentions: BotChannelMention[]
      targets: T[]
    }
  | {
      ok: false
      code: ResolveChannelMentionsErrorCode
      reason: string
      candidates?: MentionCandidate[]
    }

/**
 * Shared multi-mention resolver for `post_channel_message` and `respond_to_channel_message`.
 *
 * - Extracts zero, one, or more body `@handle` mentions from `text`.
 * - Resolves every mention strictly against current members of the caller's flat channel
 *   (`@<canonical-id>` > `@<current-name-slug>` > normalized display name / `@"Name With Spaces"`).
 * - Deduplicates resolved mentions by canonical `bot.id`, preserving first-appearance order.
 * - Rejects self-mentions, unknown `@token`s (with backtick-escaping guidance and scope-first
 *   `Use message_bot...` hints for visible external top-level peers, zero leakage for foreign bots),
 *   and ambiguous mentions (with structured candidate `@<id>` handles), collecting all failures
 *   into one clear error before any mutation occurs.
 * - Allows zero-mention posts (`mentions: []`, `targets: []`).
 */
export function resolveChannelMessageMentions<T extends BotChannelMemberRef>(input: {
  senderBotId: string
  text: string
  allBots: ReadonlyArray<T>
}): ResolveChannelMentionsResult<T> {
  const sender = input.allBots.find((b) => b.id === input.senderBotId)
  if (!sender) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Sender bot "${input.senderBotId}" does not exist.`,
    }
  }
  const channelId = resolveBotChannelId(input.senderBotId, input.allBots)
  if (!channelId) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Channel for bot "${input.senderBotId}" does not exist.`,
    }
  }
  const channelMembers = listChannelMembers(channelId, input.allBots)
  const membersById = new Map<string, T>(channelMembers.map((m) => [m.id, m]))
  const foundLabels = extractChannelMentionTokens(input.text, channelMembers)
  if (foundLabels.length === 0) {
    return { ok: true, channelId, mentions: [], targets: [] }
  }

  const dedupedMentions: BotChannelMention[] = []
  const dedupedTargets: T[] = []
  const seenBotIds = new Set<string>()
  const errors: Array<{ code: ResolveChannelMentionsErrorCode; reason: string; candidates?: MentionCandidate[] }> = []
  const allCandidates: MentionCandidate[] = []
  const seenCandidateIds = new Set<string>()

  for (const label of foundLabels) {
    const resolved = resolveExplicitChannelMention({
      rawMention: label,
      senderBotId: input.senderBotId,
      members: channelMembers,
    })
    if (resolved.ok) {
      if (!seenBotIds.has(resolved.mention.botId)) {
        seenBotIds.add(resolved.mention.botId)
        dedupedMentions.push(resolved.mention)
        const target = membersById.get(resolved.mention.botId)
        if (target) dedupedTargets.push(target)
      }
      continue
    }

    if (resolved.code === 'unknown_mention') {
      const scoped = resolveBotTarget({
        callerBotId: input.senderBotId,
        ref: resolved.unresolvedLabel ?? label,
        bots: input.allBots,
        scope: 'channel_message',
        allowDisplayName: true,
      })
      if (!scoped.ok && scoped.code === 'access_denied') {
        errors.push({ code: 'access_denied', reason: scoped.reason })
        continue
      }
      errors.push({ code: 'unknown_mention', reason: resolved.reason })
      continue
    }

    const mappedCode: ResolveChannelMentionsErrorCode =
      resolved.code === 'self_mention'
        ? 'self_message'
        : resolved.code === 'ambiguous_mention'
          ? 'ambiguous_mention'
          : 'invalid_args'
    errors.push({
      code: mappedCode,
      reason: resolved.reason,
      ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
    })
    if (resolved.candidates) {
      for (const c of resolved.candidates) {
        if (!seenCandidateIds.has(c.botId)) {
          seenCandidateIds.add(c.botId)
          allCandidates.push(c)
        }
      }
    }
  }

  if (errors.length > 0) {
    const primaryCode = errors[0].code
    const uniqueReasons = [...new Set(errors.map((e) => e.reason))]
    return {
      ok: false,
      code: primaryCode,
      reason: uniqueReasons.join(' '),
      ...(allCandidates.length > 0 ? { candidates: allCandidates } : {}),
    }
  }

  return {
    ok: true,
    channelId,
    mentions: dedupedMentions,
    targets: dedupedTargets,
  }
}

export interface ValidatedChannelPostArgs {
  text: string
  attachments?: readonly unknown[]
  replyToSeq?: number
}

/**
 * Shared argument validator for `post_channel_message`, used identically by tool handlers
 * and `beforeToolCall` policy pre-checks.
 * Rejects removed v1 recipient properties (`botId`, `mention`, `recipientBotId`).
 */
export function validateChannelPostArgs(
  rawArgs: unknown,
  options?: { maxAttachments?: number },
): { ok: true; value: ValidatedChannelPostArgs } | { ok: false; code: 'invalid_args'; reason: string } {
  const params = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}

  const removedRecipientKeys = ['botId', 'mention', 'recipientBotId'].filter(
    (key) => Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined,
  )
  if (removedRecipientKeys.length > 0) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: `post_channel_message does not accept removed recipient parameter(s) (${removedRecipientKeys.join(', ')}). Address channel members inline in text using @<handle> mentions and/or pass replyToSeq to reply to an existing channel message.`,
    }
  }

  if (params.text !== undefined && typeof params.text !== 'string') {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Invalid text parameter: expected a string.',
    }
  }
  const text = typeof params.text === 'string' ? params.text.trim() : ''

  const hasAttachmentsParam = params.attachments !== undefined
  if (hasAttachmentsParam && !Array.isArray(params.attachments)) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Invalid attachments parameter: expected an array of attachment objects.',
    }
  }
  const attachments = Array.isArray(params.attachments) ? params.attachments : undefined
  if (hasAttachmentsParam && attachments && attachments.length === 0) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Provide at least one attachment when passing the attachments array, or omit it.',
    }
  }
  if (options?.maxAttachments && attachments && attachments.length > options.maxAttachments) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: `Too many attachments (${attachments.length}); maximum is ${options.maxAttachments}.`,
    }
  }

  let replyToSeq: number | undefined
  if (params.replyToSeq !== undefined && params.replyToSeq !== null) {
    if (
      typeof params.replyToSeq !== 'number' ||
      !Number.isSafeInteger(params.replyToSeq) ||
      params.replyToSeq <= 0
    ) {
      return {
        ok: false,
        code: 'invalid_args',
        reason: 'Invalid replyToSeq: provide a positive integer channel event seq.',
      }
    }
    replyToSeq = params.replyToSeq
  }

  if (!text && (!attachments || attachments.length === 0)) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Provide non-empty message text (or attachments).',
    }
  }

  return {
    ok: true,
    value: {
      text,
      ...(attachments?.length ? { attachments } : {}),
      ...(replyToSeq !== undefined ? { replyToSeq } : {}),
    },
  }
}

export interface ValidatedRespondToChannelArgs {
  noResponse: boolean
  text?: string
  attachments?: readonly unknown[]
}

/**
 * Shared argument validator for `respond_to_channel_message`, used identically by tool handlers
 * and `beforeToolCall` policy pre-checks.
 * Rejects `replyToSeq`, `botId`, `mention`, and `recipientBotId` explicitly.
 */
export function validateRespondToChannelArgs(
  rawArgs: unknown,
  options?: { maxAttachments?: number },
): { ok: true; value: ValidatedRespondToChannelArgs } | { ok: false; code: 'invalid_args'; reason: string } {
  const params = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}

  const disallowedKeys = ['replyToSeq', 'botId', 'mention', 'recipientBotId'].filter(
    (key) => Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined,
  )
  if (disallowedKeys.length > 0) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: `respond_to_channel_message does not accept ${disallowedKeys.join(', ')}. It automatically replies to the triggering channel event seq (and addresses any inline @<handle> mentions in text). To reply to a different channel event, use post_channel_message.`,
    }
  }

  if (params.noResponse !== undefined && typeof params.noResponse !== 'boolean') {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Invalid noResponse parameter: expected a boolean.',
    }
  }
  const noResponse = params.noResponse === true

  if (params.text !== undefined && typeof params.text !== 'string') {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Invalid text parameter: expected a string.',
    }
  }
  const text = typeof params.text === 'string' ? params.text.trim() : ''

  const hasAttachmentsParam = params.attachments !== undefined
  if (hasAttachmentsParam && !Array.isArray(params.attachments)) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Invalid attachments parameter: expected an array of attachment objects.',
    }
  }
  const attachments = Array.isArray(params.attachments) ? params.attachments : undefined
  if (hasAttachmentsParam && attachments && attachments.length === 0) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Provide at least one attachment when passing the attachments array, or omit it.',
    }
  }
  if (options?.maxAttachments && attachments && attachments.length > options.maxAttachments) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: `Too many attachments (${attachments.length}); maximum is ${options.maxAttachments}.`,
    }
  }

  if (noResponse) {
    if (text || (attachments && attachments.length > 0)) {
      return {
        ok: false,
        code: 'invalid_args',
        reason: 'Provide either noResponse: true OR a response payload (text/attachments), not both.',
      }
    }
    return { ok: true, value: { noResponse: true } }
  }

  if (!text && (!attachments || attachments.length === 0)) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: 'Provide non-empty response text (or attachments), or set noResponse: true to close without posting.',
    }
  }

  return {
    ok: true,
    value: {
      noResponse: false,
      ...(text ? { text } : {}),
      ...(attachments?.length ? { attachments } : {}),
    },
  }
}

/**
 * Legacy helper: extract and resolve mentions from message text.
 * Now delegates to `extractChannelMentionTokens` and rejects multi-recipient mentions only when callers explicitly call it.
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
      reason: 'Provide a @<handle> or @<name> mention in message text.',
    }
  }

  const foundLabels = extractChannelMentionTokens(text, input.members)
  if (foundLabels.length === 0) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'No @<handle> or @<name> mention found in message text.',
    }
  }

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
          'Multiple distinct recipients detected in text; use resolveChannelMessageMentions for multi-mention delivery.',
      }
    }
  }

  const [only] = distinctTargets.values()
  return { ok: true, mention: only }
}

/**
 * Shared target resolver for `post_channel_message` used identically by BOTH policy pre-checks
 * and the `dispatchChannelMessage` handler.
 *
 * - Resolves `mention`, `botId`, or inline `@...` text mentions strictly within the caller's
 *   flat channel first (canonical ID -> current name slug -> normalized display name).
 * - When both `mention` and `botId` are passed, verifies they resolve to the same canonical bot.
 * - Only when not found in the channel, checks the caller's other already-visible set
 *   (top-level peers for top-level callers) to provide a helpful `Use message_bot...` hint.
 * - Never leaks invisible foreign sub-bots or cross-channel peers to sub-bots.
 */
export function resolveChannelMessageTarget<T extends BotChannelMemberRef>(input: {
  senderBotId: string
  targetBotId?: string
  mention?: string
  text: string
  allBots: ReadonlyArray<T>
}):
  | {
      ok: true
      channelId: string
      target: T
      mention: BotChannelMention
    }
  | {
      ok: false
      code:
        | 'not_found'
        | 'invalid_args'
        | 'self_message'
        | 'access_denied'
        | 'unknown_mention'
        | 'ambiguous_mention'
        | 'multiple_recipients'
      reason: string
      candidates?: MentionCandidate[]
    } {
  const sender = input.allBots.find((b) => b.id === input.senderBotId)
  if (!sender) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Sender bot "${input.senderBotId}" does not exist.`,
    }
  }
  const channelId = resolveBotChannelId(input.senderBotId, input.allBots)
  if (!channelId) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Channel for bot "${input.senderBotId}" does not exist.`,
    }
  }
  const channelMembers = listChannelMembers(channelId, input.allBots)

  const rawTargetId = typeof input.targetBotId === 'string' ? input.targetBotId.trim() : ''
  const rawMention = typeof input.mention === 'string' ? input.mention.trim() : ''

  const resolveSingleExplicit = (
    rawRef: string,
  ):
    | { ok: true; target: T; mention: BotChannelMention }
    | {
        ok: false
        code:
          | 'invalid_args'
          | 'self_message'
          | 'access_denied'
          | 'unknown_mention'
          | 'ambiguous_mention'
          | 'multiple_recipients'
        reason: string
        candidates?: MentionCandidate[]
      } => {
    // Use resolveExplicitChannelMention first for multi-recipient and quoted-mention handling.
    const explicit = resolveExplicitChannelMention({
      rawMention: rawRef,
      senderBotId: input.senderBotId,
      members: channelMembers,
    })
    if (explicit.ok) {
      const target = channelMembers.find((m) => m.id === explicit.mention.botId)!
      return { ok: true, target, mention: explicit.mention }
    }
    if (explicit.code === 'unknown_mention') {
      // Scope-first visible hint check (e.g. top-level owner -> top-level peer => use message_bot).
      const scoped = resolveBotTarget({
        callerBotId: input.senderBotId,
        ref: explicit.unresolvedLabel ?? rawRef,
        bots: input.allBots,
        scope: 'channel_message',
        allowDisplayName: true,
      })
      if (!scoped.ok && scoped.code === 'access_denied') {
        return { ok: false, code: 'access_denied', reason: scoped.reason }
      }
      return { ok: false, code: 'unknown_mention', reason: explicit.reason }
    }
    return {
      ok: false,
      code:
        explicit.code === 'self_mention'
          ? 'self_message'
          : explicit.code === 'invalid_mention'
            ? 'invalid_args'
            : explicit.code,
      reason: explicit.reason,
      ...(explicit.candidates ? { candidates: explicit.candidates } : {}),
    }
  }

  if (rawMention && rawTargetId) {
    const resolvedMention = resolveSingleExplicit(rawMention)
    if (!resolvedMention.ok) return resolvedMention
    const resolvedBotId = resolveSingleExplicit(rawTargetId)
    if (!resolvedBotId.ok) return resolvedBotId
    if (resolvedMention.target.id !== resolvedBotId.target.id) {
      return {
        ok: false,
        code: 'multiple_recipients',
        reason: `Conflicting targets: botId "${rawTargetId}" (${formatBotHandle(resolvedBotId.target.id)}) does not match mention "${rawMention}" (${formatBotHandle(resolvedMention.target.id)}). Only one recipient is allowed per channel message.`,
      }
    }
    return {
      ok: true,
      channelId,
      target: resolvedMention.target,
      mention: resolvedMention.mention,
    }
  }

  if (rawMention || rawTargetId) {
    const resolved = resolveSingleExplicit(rawMention || rawTargetId)
    if (!resolved.ok) return resolved
    return {
      ok: true,
      channelId,
      target: resolved.target,
      mention: resolved.mention,
    }
  }

  const fromText = resolveChannelMentionFromText({
    text: input.text,
    senderBotId: input.senderBotId,
    members: channelMembers,
  })
  if (fromText.ok) {
    const target = channelMembers.find((m) => m.id === fromText.mention.botId)!
    return { ok: true, channelId, target, mention: fromText.mention }
  }
  if (fromText.code === 'unknown_mention' && fromText.unresolvedLabel) {
    const scoped = resolveBotTarget({
      callerBotId: input.senderBotId,
      ref: fromText.unresolvedLabel,
      bots: input.allBots,
      scope: 'channel_message',
      allowDisplayName: true,
    })
    if (!scoped.ok && scoped.code === 'access_denied') {
      return { ok: false, code: 'access_denied', reason: scoped.reason }
    }
  }
  return {
    ok: false,
    code:
      fromText.code === 'self_mention'
        ? 'self_message'
        : fromText.code === 'invalid_mention'
          ? 'invalid_args'
          : fromText.code,
    reason: fromText.reason,
    ...(fromText.candidates ? { candidates: fromText.candidates } : {}),
  }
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
 * Project a `message.posted` event's text so `@"Old Name"`, `@OldName`, and `@<old-name-slug>`
 * mentions render with the recipient's current bot name / name slug (falling back to `nameAtSend`
 * if deleted).
 *
 * - Never mutates the stored event.
 * - Never corrupts Markdown inline code spans or fenced code blocks.
 * - Never rewrites `@<canonical-id>` on rename (it remains permanently valid).
 * - Treats `-` as a non-boundary character so `@qa-helper` is never partially rewritten.
 */
export function projectChannelMessageText(
  text: string,
  mentions: readonly BotChannelMention[],
  currentNameById: ReadonlyMap<string, string>,
): string {
  const segments = splitMarkdownCodeSegments(text)
  const boundaryLookahead = '(?=$|[\\s,.:;!?()\\[\\]{}<>"\'])'
  const prefixBoundary = '(^|[^\\p{L}\\p{N}_.+@-])'

  for (const mention of mentions) {
    const displayName = resolveChannelDisplayName(mention.botId, mention.nameAtSend, currentNameById)
    const oldName = mention.nameAtSend?.trim() ?? ''
    if (!oldName || displayName === oldName) continue

    const canonicalIdLower = mention.botId.trim().toLowerCase()
    const oldSlug = deriveBotNameSlug(oldName)
    const newSlug = deriveBotNameSlug(displayName)
    const slugReplacement = newSlug ? `@${newSlug}` : formatBotHandle(mention.botId)
    const quotedReplacement = /\s/.test(displayName) ? `@"${displayName}"` : `@${displayName}`

    const quotedOldRe = new RegExp(`@"${escapeRegex(oldName)}"`, 'gi')
    const oldNameLower = oldName.toLowerCase()
    const oldNameEqualsId = oldNameLower === canonicalIdLower
    const oldSlugEqualsId = oldSlug !== null && oldSlug === canonicalIdLower
    const oldSlugEqualsOldNameLower = oldSlug !== null && oldSlug === oldNameLower

    for (const seg of segments) {
      if (seg.isCode) continue
      let chunk = seg.text

      // 1. Quoted old display name: @"Old Name" -> @"New Name" / @NewName
      chunk = chunk.replace(quotedOldRe, () => quotedReplacement)

      // 2. Bare old display name and/or old name slug (never rewriting @<canonical-id>).
      if (oldSlugEqualsOldNameLower) {
        if (!oldNameEqualsId) {
          const singleTokenRe = new RegExp(
            `${prefixBoundary}@(${escapeRegex(oldName)})${boundaryLookahead}`,
            'giu',
          )
          chunk = chunk.replace(singleTokenRe, (_full, lead: string, matched: string) => {
            // Preserve slug style when authored as all-lowercase slug (e.g. `@qa` -> `@release-qa`),
            // and display-name style when authored with uppercase (e.g. `@QA` -> `@Release QA`).
            if (matched === oldSlug) {
              return `${lead}${slugReplacement}`
            }
            return `${lead}@${displayName}`
          })
        }
      } else {
        if (!oldNameEqualsId) {
          const bareOldRe = new RegExp(
            `${prefixBoundary}@${escapeRegex(oldName)}${boundaryLookahead}`,
            'giu',
          )
          chunk = chunk.replace(bareOldRe, (_full, lead: string) => `${lead}@${displayName}`)
        }
        if (oldSlug && !oldSlugEqualsId) {
          const slugOldRe = new RegExp(
            `${prefixBoundary}@${escapeRegex(oldSlug)}${boundaryLookahead}`,
            'giu',
          )
          chunk = chunk.replace(slugOldRe, (_full, lead: string) => `${lead}${slugReplacement}`)
        }
      }

      seg.text = chunk
    }
  }

  return segments.map((s) => s.text).join('')
}

/** Return the effective display mentions list for a `message.posted` event (backward-compatible with v1 `recipientBotId`). */
export function resolveChannelEventMentionsForDisplay(
  payload: Pick<ChannelMessagePostedPayload, 'mentions' | 'recipientBotId'>,
): BotChannelMention[] {
  if (Array.isArray(payload.mentions) && payload.mentions.length > 0) {
    return payload.mentions
  }
  const legacyRecipient = typeof payload.recipientBotId === 'string' ? payload.recipientBotId.trim() : ''
  if (legacyRecipient) {
    return [{ botId: legacyRecipient, nameAtSend: legacyRecipient }]
  }
  return []
}

// eslint-disable-next-line no-control-regex
const CHANNEL_PREVIEW_CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

/** Build a bounded, sanitized single-line preview excerpt for `replyToPreview`. */
export function makeChannelReplyPreview(
  text: string,
  attachments?: readonly BotChannelAttachmentMeta[],
  maxChars = BOT_CHANNEL_REPLY_PREVIEW_MAX_CHARS,
): string {
  const cleaned = text
    .replace(CHANNEL_PREVIEW_CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const base =
    cleaned ||
    (attachments && attachments.length > 0
      ? attachments.length === 1
        ? `[Attachment: ${attachments[0].name}]`
        : `[${attachments.length} attachments: ${attachments.map((a) => a.name).join(', ')}]`
      : '')
  if (!base) return ''
  const cap = Math.max(16, Math.floor(maxChars))
  return base.length > cap ? `${base.slice(0, cap - 1).trimEnd()}…` : base
}

/** Extract plain searchable text from a channel event for persistent SQLite FTS5 indexing (`bot_channel_events_fts`). */
export function extractChannelEventSearchText(event: BotChannelEvent): string {
  const parts: string[] = [event.type, event.actorBotId]
  const push = (val: string | null | undefined) => {
    const trimmed = typeof val === 'string' ? val.trim() : ''
    if (trimmed) parts.push(trimmed)
  }
  const pushIdentity = (botId?: string | null, name?: string | null) => {
    push(botId)
    push(name)
    if (name) {
      const nameSlug = deriveBotNameSlug(name)
      if (nameSlug) push(nameSlug)
    }
  }

  switch (event.type) {
    case 'message.posted': {
      pushIdentity(event.payload.senderBotId, event.payload.senderNameAtSend)
      if (event.payload.recipientBotId) pushIdentity(event.payload.recipientBotId, undefined)
      for (const m of event.payload.mentions) {
        pushIdentity(m.botId, m.nameAtSend)
      }
      if (event.payload.replyToSeq !== undefined) {
        parts.push(`#${event.payload.replyToSeq}`)
      }
      pushIdentity(event.payload.replyToAuthorBotId, event.payload.replyToAuthorNameAtSend)
      push(event.payload.replyToPreview)
      push(event.payload.text)
      if (event.payload.attachments?.length) {
        for (const att of event.payload.attachments) {
          push(att.name)
        }
      }
      break
    }
    case 'bot.turn.settled': {
      pushIdentity(event.payload.botId, event.payload.botNameAtSend)
      push(event.payload.status)
      push(event.payload.responseOutcome)
      if (event.payload.responseChannelSeq) parts.push(`#${event.payload.responseChannelSeq}`)
      push(event.payload.summary)
      push(event.payload.error)
      break
    }
    case 'bot.renamed': {
      pushIdentity(event.payload.botId, event.payload.previousName)
      pushIdentity(event.payload.botId, event.payload.newName)
      break
    }
    case 'bot.joined': {
      pushIdentity(event.payload.botId, event.payload.botName)
      push(event.payload.role)
      break
    }
    case 'bot.left': {
      pushIdentity(event.payload.botId, event.payload.botName)
      push(event.payload.reason)
      break
    }
    case 'channel.created': {
      pushIdentity(event.payload.ownerBotId, event.payload.ownerName)
      break
    }
  }

  return parts.join('\n')
}

/** Return a single-line human summary for any channel event (for BotChannelSummary / bot-list UI previews). */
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
      const displayMentions = resolveChannelEventMentionsForDisplay(event.payload)
      const mentionNames = displayMentions.map(
        (m) => `@${resolveChannelDisplayName(m.botId, m.nameAtSend, currentNameById)}`,
      )
      const replyPrefix =
        typeof event.payload.replyToSeq === 'number' ? ` ↩ #${event.payload.replyToSeq}` : ''
      const mentionPrefix = mentionNames.length > 0 ? ` → ${mentionNames.join(', ')}` : ''
      const body = projectChannelMessageText(event.payload.text, event.payload.mentions, currentNameById)
        .replace(/\s+/g, ' ')
        .trim()
      const preview = body.length > 140 ? `${body.slice(0, 139).trimEnd()}…` : body
      return `${sender}${replyPrefix}${mentionPrefix}: ${preview || '(attachment)'}`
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

export interface FormattedChannelEventForTool {
  /** Rendered multi-line tool text representation of the event (never truncated to 140 chars). */
  rendered: string
  /** Full projected primary text content (e.g. `message.posted` text or `bot.turn.settled` summary). */
  contentText: string
  /** Returned slice of `contentText` after applying `offset`/`maxChars`. */
  returnedContent: string
  totalChars: number
  returnedChars: number
  offset: number
  truncated: boolean
  hasMore: boolean
  nextOffset: number | null
}

/**
 * Render a full rename-projected channel event for `read_channel` and `get_channel_event` tool text output.
 * Supports deterministic character-offset chunking for oversized events with a `get_channel_event` hint.
 */
export function formatChannelEventForReadTool(
  event: BotChannelEvent,
  currentNameById: ReadonlyMap<string, string> = new Map(),
  options?: { offset?: number; maxChars?: number },
): FormattedChannelEventForTool {
  const ts = new Date(event.at).toISOString()
  const maxChars =
    typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars) && options.maxChars >= 1
      ? Math.floor(options.maxChars)
      : undefined

  if (event.type === 'message.posted') {
    const sender = resolveChannelDisplayName(
      event.payload.senderBotId,
      event.payload.senderNameAtSend,
      currentNameById,
    )
    const displayMentions = resolveChannelEventMentionsForDisplay(event.payload)
    const mentionList = displayMentions.map(
      (m) => `@${resolveChannelDisplayName(m.botId, m.nameAtSend, currentNameById)} (${formatBotHandle(m.botId)})`,
    )
    const replyPart =
      typeof event.payload.replyToSeq === 'number'
        ? (() => {
            const replyAuthor = event.payload.replyToAuthorBotId
              ? resolveChannelDisplayName(
                  event.payload.replyToAuthorBotId,
                  event.payload.replyToAuthorNameAtSend ?? event.payload.replyToAuthorBotId,
                  currentNameById,
                )
              : event.payload.replyToAuthorNameAtSend?.trim() || ''
            return replyAuthor
              ? ` (reply to #${event.payload.replyToSeq} by ${replyAuthor})`
              : ` (reply to #${event.payload.replyToSeq})`
          })()
        : ''
    const mentionPart = mentionList.length > 0 ? ` → ${mentionList.join(', ')}` : ''
    const header = `#${event.seq} [message.posted] (${ts}) ${sender} (${formatBotHandle(event.payload.senderBotId)})${replyPart}${mentionPart}`

    const projectedText = projectChannelMessageText(event.payload.text, event.payload.mentions, currentNameById)
    const totalChars = projectedText.length
    const safeOffset = Math.max(0, Math.min(totalChars, Math.floor(options?.offset ?? 0)))
    const limit = maxChars ?? Math.max(1, totalChars)
    const returnedContent = maxChars !== undefined ? projectedText.slice(safeOffset, safeOffset + limit) : projectedText.slice(safeOffset)
    const hasMore = safeOffset + returnedContent.length < totalChars
    const truncated = safeOffset > 0 || hasMore
    const nextOffset = hasMore ? safeOffset + returnedContent.length : null

    const lines: string[] = [header]
    if (typeof event.payload.replyToSeq === 'number' && event.payload.replyToPreview) {
      lines.push(`> #${event.payload.replyToSeq}: ${event.payload.replyToPreview}`)
    }
    if (returnedContent) {
      lines.push(returnedContent)
    } else if (totalChars === 0 && event.payload.attachments?.length) {
      lines.push('(attachment)')
    }
    if (hasMore && nextOffset !== null) {
      lines.push(
        `[Truncated: chars ${safeOffset}–${nextOffset} of ${totalChars}. Call get_channel_event({ seq: ${event.seq}, offset: ${nextOffset}, maxChars: ${limit} }) for more.]`,
      )
    }
    if (event.payload.attachments && event.payload.attachments.length > 0) {
      const attDesc = event.payload.attachments
        .map((att) => (att.kind ? `${att.name} (${att.kind})` : att.name))
        .join(', ')
      lines.push(`Attachments: ${attDesc}`)
    }
    return {
      rendered: lines.join('\n'),
      contentText: projectedText,
      returnedContent,
      totalChars,
      returnedChars: returnedContent.length,
      offset: safeOffset,
      truncated,
      hasMore,
      nextOffset,
    }
  }

  if (event.type === 'bot.turn.settled') {
    const name = resolveChannelDisplayName(event.payload.botId, event.payload.botNameAtSend, currentNameById)
    const verb = event.payload.status === 'error' ? 'ended with error' : 'settled'
    const outcomeTag = event.payload.responseOutcome ? ` [${event.payload.responseOutcome}]` : ''
    const respSeqTag =
      typeof event.payload.responseChannelSeq === 'number' ? ` (response #${event.payload.responseChannelSeq})` : ''
    const fullContent = [event.payload.summary, event.payload.error].filter(Boolean).join(' — ').trim()
    const totalChars = fullContent.length
    const safeOffset = Math.max(0, Math.min(totalChars, Math.floor(options?.offset ?? 0)))
    const limit = maxChars ?? Math.max(1, totalChars)
    const returnedContent = maxChars !== undefined ? fullContent.slice(safeOffset, safeOffset + limit) : fullContent.slice(safeOffset)
    const hasMore = safeOffset + returnedContent.length < totalChars
    const truncated = safeOffset > 0 || hasMore
    const nextOffset = hasMore ? safeOffset + returnedContent.length : null
    const header = `#${event.seq} [bot.turn.settled] (${ts}) ${name} (${formatBotHandle(event.payload.botId)}) ${verb}${outcomeTag}${respSeqTag}`
    const lines = [returnedContent ? `${header}: ${returnedContent}` : header]
    if (hasMore && nextOffset !== null) {
      lines.push(
        `[Truncated: chars ${safeOffset}–${nextOffset} of ${totalChars}. Call get_channel_event({ seq: ${event.seq}, offset: ${nextOffset}, maxChars: ${limit} }) for more.]`,
      )
    }
    return {
      rendered: lines.join('\n'),
      contentText: fullContent,
      returnedContent,
      totalChars,
      returnedChars: returnedContent.length,
      offset: safeOffset,
      truncated,
      hasMore,
      nextOffset,
    }
  }

  const summary = formatChannelEventSummary(event, currentNameById)
  const totalChars = summary.length
  const safeOffset = Math.max(0, Math.min(totalChars, Math.floor(options?.offset ?? 0)))
  const limit = maxChars ?? Math.max(1, totalChars)
  const returnedContent = maxChars !== undefined ? summary.slice(safeOffset, safeOffset + limit) : summary.slice(safeOffset)
  const hasMore = safeOffset + returnedContent.length < totalChars
  const truncated = safeOffset > 0 || hasMore
  const nextOffset = hasMore ? safeOffset + returnedContent.length : null
  const rendered = `#${event.seq} [${event.type}] (${ts}) ${returnedContent}`
  return {
    rendered,
    contentText: summary,
    returnedContent,
    totalChars,
    returnedChars: returnedContent.length,
    offset: safeOffset,
    truncated,
    hasMore,
    nextOffset,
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

/**
 * Check whether a channel event matches a case-insensitive UI search query.
 * Matches display names, message text/summaries, canonical IDs, `@<id>`, and `@<name-slug>`
 * (with optional single leading `@` stripped).
 */
export function matchesChannelEventSearch(
  event: BotChannelEvent,
  query: string,
  currentNameById: ReadonlyMap<string, string> = new Map(),
): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  const stripped = needle.startsWith('@') && needle.length > 1 ? needle.slice(1) : ''
  const slugNeedle = (stripped || needle)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()

  const matchesIdentity = (name: string | undefined, botId?: string): boolean => {
    if (botId) {
      const idLower = botId.toLowerCase()
      if (idLower.includes(needle) || (stripped && idLower.includes(stripped))) return true
      if (`@${idLower}`.includes(needle)) return true
    }
    if (name) {
      const nameLower = name.toLowerCase()
      if (nameLower.includes(needle) || (stripped && nameLower.includes(stripped))) return true
      const nameSlug = deriveBotNameSlug(name)
      if (nameSlug) {
        if (nameSlug.includes(slugNeedle) || `@${nameSlug}`.includes(needle)) return true
      }
    }
    return false
  }

  const summary = formatChannelEventSummary(event, currentNameById).toLowerCase()
  if (summary.includes(needle)) return true
  if (event.type.toLowerCase().includes(needle)) return true
  if (matchesIdentity(currentNameById.get(event.actorBotId), event.actorBotId)) return true
  switch (event.type) {
    case 'message.posted':
      return (
        event.payload.text.toLowerCase().includes(needle) ||
        (event.payload.replyToPreview?.toLowerCase().includes(needle) ?? false) ||
        (event.payload.replyToSeq !== undefined && `#${event.payload.replyToSeq}`.includes(needle)) ||
        matchesIdentity(event.payload.senderNameAtSend, event.payload.senderBotId) ||
        matchesIdentity(currentNameById.get(event.payload.senderBotId), event.payload.senderBotId) ||
        (event.payload.recipientBotId
          ? matchesIdentity(currentNameById.get(event.payload.recipientBotId), event.payload.recipientBotId)
          : false) ||
        (event.payload.replyToAuthorBotId
          ? matchesIdentity(event.payload.replyToAuthorNameAtSend, event.payload.replyToAuthorBotId) ||
            matchesIdentity(currentNameById.get(event.payload.replyToAuthorBotId), event.payload.replyToAuthorBotId)
          : false) ||
        event.payload.mentions.some(
          (m) =>
            matchesIdentity(m.nameAtSend, m.botId) ||
            matchesIdentity(currentNameById.get(m.botId), m.botId),
        ) ||
        (event.payload.attachments?.some((att) => att.name.toLowerCase().includes(needle)) ?? false)
      )
    case 'bot.turn.settled':
      return (
        event.payload.summary.toLowerCase().includes(needle) ||
        (event.payload.error?.toLowerCase().includes(needle) ?? false) ||
        matchesIdentity(event.payload.botNameAtSend, event.payload.botId) ||
        matchesIdentity(currentNameById.get(event.payload.botId), event.payload.botId)
      )
    case 'bot.renamed':
      return (
        matchesIdentity(event.payload.previousName, event.payload.botId) ||
        matchesIdentity(event.payload.newName, event.payload.botId)
      )
    case 'bot.joined':
    case 'bot.left':
      return (
        matchesIdentity(event.payload.botName, event.payload.botId) ||
        matchesIdentity(currentNameById.get(event.payload.botId), event.payload.botId)
      )
    case 'channel.created':
      return (
        matchesIdentity(event.payload.ownerName, event.payload.ownerBotId) ||
        matchesIdentity(currentNameById.get(event.payload.ownerBotId), event.payload.ownerBotId)
      )
  }
}
