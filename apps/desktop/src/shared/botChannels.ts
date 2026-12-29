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

  const candidateNodes: BotHandleNode[] = input.members.map((m) => ({
    id: m.id,
    name: m.name,
    parentBotId: null,
  }))
  const matched = matchBotCandidatesByRef(parsed.value, candidateNodes, { allowDisplayName: true })

  if (matched.status === 'none') {
    return {
      ok: false,
      code: 'unknown_mention',
      reason: `Unknown channel member "@${unquoted}". Use list_bots (scope: "channel") to see current channel members.`,
      unresolvedLabel: unquoted,
    }
  }

  if (matched.status === 'ambiguous') {
    const candidates: MentionCandidate[] = matched.matches.map((m) => ({
      botId: m.id,
      name: m.name || m.id,
    }))
    const formatted = candidates.map((c) => `"${c.name}" (${formatBotHandle(c.botId)})`).join(', ')
    const exampleHandle = candidates[0] ? formatBotHandle(candidates[0].botId) : '@<id>'
    return {
      ok: false,
      code: 'ambiguous_mention',
      reason: `Ambiguous mention "@${unquoted}" matches multiple channel members: ${formatted}. Disambiguate using a stable handle (e.g. ${exampleHandle}).`,
      candidates,
    }
  }

  const target = matched.bot
  if (target.id === input.senderBotId) {
    return {
      ok: false,
      code: 'self_mention',
      reason: `Self-mention is not allowed: "${target.name || target.id}" (${formatBotHandle(target.id)}) cannot mention itself.`,
    }
  }

  return {
    ok: true,
    mention: { botId: target.id, nameAtSend: target.name || target.id },
  }
}

/**
 * Extract and resolve `@<id>`, `@<name-slug>`, `@<name>`, or `@"Name With Spaces"` mentions
 * from message text against current channel members.
 *
 * - Skips Markdown inline code spans and fenced code blocks to avoid false positives.
 * - Skips email-like patterns and double-`@` prefixes.
 * - Matches known member IDs, name slugs, and display names longest-first at boundaries
 *   (treating `-` as a non-boundary character so `@qa-helper` never partially matches `QA`).
 * - Enforces v1 single-recipient, no-self-mention, unknown-member, and ambiguity rules.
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
      reason: 'Provide a target botId, mention, or @<handle> / @<name> in message text.',
    }
  }

  // Known member IDs, name slugs, and display names sorted longest-first so longer tokens
  // (e.g. "qa-helper" or "Docs Worker") always match before shorter prefixes (e.g. "qa" or "Docs").
  const candidateTokensMap = new Map<string, string>()
  for (const m of input.members) {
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

  if (foundLabels.length === 0) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'No @<handle> or @<name> mention found. Specify botId, mention, or include @<handle> in the message.',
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
        matchesIdentity(event.payload.senderNameAtSend, event.payload.senderBotId) ||
        matchesIdentity(currentNameById.get(event.payload.senderBotId), event.payload.senderBotId) ||
        matchesIdentity(currentNameById.get(event.payload.recipientBotId), event.payload.recipientBotId) ||
        event.payload.mentions.some(
          (m) =>
            matchesIdentity(m.nameAtSend, m.botId) ||
            matchesIdentity(currentNameById.get(m.botId), m.botId),
        )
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
