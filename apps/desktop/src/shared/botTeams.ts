/**
 * Flat, event-sourced Bot Teams: shared types, canonical tool names &
 * deprecated channel-tool alias mapping, mention resolution, rename-safe
 * projection, and event filtering helpers.
 *
 * A team is a derived grouping/context of an existing top-level bot (the team
 * leader, `parentBotId === null`) plus its direct sub-bots (team members).
 * The canonical team ID is the leader bot's ID.
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * main-process services, Desktop renderer, and Remote Web.
 */
import type { AgentAttachmentKind } from './agentChat'
import {
  deriveBotNameSlug,
  findTeamNameCollisions,
  formatBotHandle,
  isReservedTeamMemberSlug,
  normalizeDisplayNameKey,
  resolveBotTarget,
  type TeamNameCollisionIssue,
} from './botHandles'
import type { BotActiveTasksSummary } from './botTasks'

/** Canonical bot team communication tool names. */
export const BOT_TEAM_TOOL_NAMES = [
  'post_team_message',
  'respond_to_team_message',
  'read_team',
  'get_team_event',
  'search_team',
] as const

export type BotTeamToolName = (typeof BOT_TEAM_TOOL_NAMES)[number]

/**
 * Authoritative static map of deprecated legacy channel tool names to canonical
 * team tool names.
 *
 * Legacy names are NEVER advertised in model tool lists, MCP `tools/list`,
 * `ToolCatalog.list()`, `listWorkflowTools()`, or generated prompts/docs.
 * They are resolved strictly inside trusted execution, policy, and permission
 * boundaries.
 */
export const LEGACY_CHANNEL_TOOL_ALIASES: Readonly<Record<string, BotTeamToolName>> = {
  post_channel_message: 'post_team_message',
  respond_to_channel_message: 'respond_to_team_message',
  read_channel: 'read_team',
  get_channel_event: 'get_team_event',
  search_channel: 'search_team',
}

/**
 * Deprecated camelCase QuickJS workflow tool identifiers mapped to canonical
 * team tool names (`ctx.tools.postChannelMessage(...)`, etc.).
 */
export const LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS: Readonly<Record<string, BotTeamToolName>> = {
  postChannelMessage: 'post_team_message',
  respondToChannelMessage: 'respond_to_team_message',
  readChannel: 'read_team',
  getChannelEvent: 'get_team_event',
  searchChannel: 'search_team',
}

/** Return true iff `name` is one of the 5 deprecated legacy channel tool names or camelCase workflow identifiers. */
export function isLegacyChannelToolAlias(name: string): boolean {
  const trimmed = name.trim()
  return (
    Object.prototype.hasOwnProperty.call(LEGACY_CHANNEL_TOOL_ALIASES, trimmed) ||
    Object.prototype.hasOwnProperty.call(LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS, trimmed)
  )
}

/**
 * Resolve a legacy channel tool name (or camelCase workflow identifier) to its
 * canonical team tool name, or return the trimmed input unchanged.
 */
export function canonicalizeBotToolName(name: string): string {
  const trimmed = name.trim()
  if (Object.prototype.hasOwnProperty.call(LEGACY_CHANNEL_TOOL_ALIASES, trimmed)) {
    return LEGACY_CHANNEL_TOOL_ALIASES[trimmed]
  }
  if (Object.prototype.hasOwnProperty.call(LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS, trimmed)) {
    return LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS[trimmed]
  }
  return trimmed
}

/** Return all legacy snake_case channel tool aliases that map to `canonicalToolName`. */
export function getLegacyAliasesForTeamTool(canonicalToolName: string): string[] {
  const out: string[] = []
  for (const [legacy, canonical] of Object.entries(LEGACY_CHANNEL_TOOL_ALIASES)) {
    if (canonical === canonicalToolName) out.push(legacy)
  }
  return out
}

/** Event types persisted in `bot_team_events` per top-level bot team. */
export const BOT_TEAM_EVENT_TYPES = [
  'team.created',
  'bot.joined',
  'bot.left',
  'bot.renamed',
  'message.posted',
  'bot.turn.settled',
] as const

export type BotTeamEventType = (typeof BOT_TEAM_EVENT_TYPES)[number]

const BOT_TEAM_EVENT_TYPE_SET: ReadonlySet<string> = new Set(BOT_TEAM_EVENT_TYPES)

export function isValidBotTeamEventType(value: unknown): value is BotTeamEventType {
  return typeof value === 'string' && BOT_TEAM_EVENT_TYPE_SET.has(value)
}

/** UI filter category for team activity streams. */
export type BotTeamEventFilter = 'all' | 'messages' | 'lifecycle'

export const BOT_TEAM_MESSAGE_EVENT_TYPES: readonly BotTeamEventType[] = ['message.posted']
export const BOT_TEAM_LIFECYCLE_EVENT_TYPES: readonly BotTeamEventType[] = [
  'team.created',
  'bot.joined',
  'bot.left',
  'bot.renamed',
  'bot.turn.settled',
]

/** Default and maximum page sizes for bot `read_team` and UI team activity pagination. */
export const BOT_TEAM_READ_DEFAULT_LIMIT = 50
export const BOT_TEAM_READ_MAX_LIMIT = 100
export const BOT_TEAM_UI_DEFAULT_LIMIT = 50
export const BOT_TEAM_UI_MAX_LIMIT = 200

/** Default maximum woken recipients per team post (fan-out cap). */
export const DEFAULT_BOT_TEAM_MAX_FANOUT = 10

/** Bounded text budget defaults for `read_team`, `get_team_event`, and `search_team`. */
export const BOT_TEAM_READ_BATCH_MAX_CHARS = 32_768
export const BOT_TEAM_EVENT_DEFAULT_MAX_CHARS = 16_384
export const BOT_TEAM_EVENT_MAX_CHARS = 65_536
export const BOT_TEAM_SEARCH_DEFAULT_LIMIT = 10
export const BOT_TEAM_SEARCH_MAX_LIMIT = 50
export const BOT_TEAM_REPLY_PREVIEW_MAX_CHARS = 200

export function clampTeamReadLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_TEAM_READ_DEFAULT_LIMIT
  }
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  if (rounded > BOT_TEAM_READ_MAX_LIMIT) return BOT_TEAM_READ_MAX_LIMIT
  return rounded
}

export function clampTeamUiLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_TEAM_UI_DEFAULT_LIMIT
  }
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  if (rounded > BOT_TEAM_UI_MAX_LIMIT) return BOT_TEAM_UI_MAX_LIMIT
  return rounded
}

export function clampTeamEventMaxChars(maxChars?: number): number {
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars)) {
    return BOT_TEAM_EVENT_DEFAULT_MAX_CHARS
  }
  const rounded = Math.floor(maxChars)
  if (rounded < 1) return 1
  if (rounded > BOT_TEAM_EVENT_MAX_CHARS) return BOT_TEAM_EVENT_MAX_CHARS
  return rounded
}

export function clampTeamSearchLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_TEAM_SEARCH_DEFAULT_LIMIT
  }
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  if (rounded > BOT_TEAM_SEARCH_MAX_LIMIT) return BOT_TEAM_SEARCH_MAX_LIMIT
  return rounded
}

/** Structured rename-safe mention stored inside `message.posted` team events. */
export interface BotTeamMention {
  botId: string
  nameAtSend: string
}

/** Attachment metadata carried in a `message.posted` team event (never inline file bodies). */
export interface BotTeamAttachmentMeta {
  name: string
  kind?: AgentAttachmentKind
  attachmentId?: string
}

export interface TeamCreatedPayload {
  leaderBotId: string
  leaderName: string
}

export interface BotJoinedPayload {
  botId: string
  botName: string
  role: 'leader' | 'member'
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

export interface TeamMessagePostedPayload {
  senderBotId: string
  senderNameAtSend: string
  /** Legacy v1 single-recipient field — omitted on new posts, kept optional for historical reads. */
  recipientBotId?: string | null
  /** Zero, one, or more deduplicated body `@handle` mentions preserving first-appearance order. */
  mentions: BotTeamMention[]
  /** True when this message was posted with the reserved `@all` team broadcast token. */
  mentionAll?: boolean
  /** Optional reply target referencing an existing `message.posted` event `seq` in the same team. */
  replyToSeq?: number
  /** Immutable snapshot of the referenced event's author bot ID at send time. */
  replyToAuthorBotId?: string
  /** Immutable snapshot of the referenced event's author display name at send time. */
  replyToAuthorNameAtSend?: string
  /** Bounded preview excerpt of the referenced event at send time (pagination-safe). */
  replyToPreview?: string
  text: string
  /** Metadata-only attachments (`name`, `kind`; no recipient-specific `attachmentId` on new posts). */
  attachments?: BotTeamAttachmentMeta[]
  sourceMessageId?: number | string | null
  sourceTurnId?: string | null
  chainId?: string | null
  hops?: number | null
}

/** Structured lifecycle response outcome recorded on `bot.turn.settled` team events. */
export type TeamTurnResponseOutcome = 'replied' | 'no_response' | 'no_reply' | 'error' | 'aborted'

export interface BotTurnSettledPayload {
  botId: string
  botNameAtSend: string
  parentBotId: string
  status: 'completed' | 'error'
  /** Concise lifecycle/status/error metadata only — never private final assistant text. */
  summary: string
  error?: string | null
  responseOutcome?: TeamTurnResponseOutcome | null
  responseTeamSeq?: number | null
  sourceMessageId?: number | string | null
  sourceTurnId?: string | null
}

export interface BotTeamPayloadMap {
  'team.created': TeamCreatedPayload
  'bot.joined': BotJoinedPayload
  'bot.left': BotLeftPayload
  'bot.renamed': BotRenamedPayload
  'message.posted': TeamMessagePostedPayload
  'bot.turn.settled': BotTurnSettledPayload
}

export type BotTeamEventPayload = BotTeamPayloadMap[BotTeamEventType]

/** Immutable append-only team stream event persisted in `bot_team_events`. */
export type BotTeamEvent =
  | {
      teamId: string
      seq: number
      type: 'team.created'
      actorBotId: string
      payload: TeamCreatedPayload
      at: number
    }
  | {
      teamId: string
      seq: number
      type: 'bot.joined'
      actorBotId: string
      payload: BotJoinedPayload
      at: number
    }
  | {
      teamId: string
      seq: number
      type: 'bot.left'
      actorBotId: string
      payload: BotLeftPayload
      at: number
    }
  | {
      teamId: string
      seq: number
      type: 'bot.renamed'
      actorBotId: string
      payload: BotRenamedPayload
      at: number
    }
  | {
      teamId: string
      seq: number
      type: 'message.posted'
      actorBotId: string
      payload: TeamMessagePostedPayload
      at: number
    }
  | {
      teamId: string
      seq: number
      type: 'bot.turn.settled'
      actorBotId: string
      payload: BotTurnSettledPayload
      at: number
    }

/** Persisted per-bot high-water mark cursor into a team activity stream. */
export interface BotTeamCursor {
  teamId: string
  botId: string
  lastSeenSeq: number
  updatedAt: number
}

/** Result returned by atomic `consumeTeamEvents` / `read_team`. */
export interface BotTeamReadBatch {
  teamId: string
  botId: string
  events: BotTeamEvent[]
  previousHighWaterMark: number
  highWaterMark: number
  latestSeq: number
  hasMore: boolean
}

/** Lightweight team summary embedded on top-level `BotSummary` rows. */
export interface BotTeamSummary {
  teamId: string
  memberCount: number
  activeMemberCount: number
  latestSeq: number
  latestEventAt: number | null
  latestEventType: BotTeamEventType | null
  latestEventPreview: string | null
}

/** Query options for reading a top-level leader bot's team activity stream in Desktop/Remote Web UI. */
export interface BotTeamQueryOptions {
  /** Return events strictly older than `beforeSeq` (newest page when omitted). */
  beforeSeq?: number
  /** Case-insensitive search filter over event text, summaries, and participant names. */
  query?: string
  /** Filter by event category (`all` | `messages` | `lifecycle`). */
  filter?: BotTeamEventFilter
  /** Bounded page size (default 50, max 200). */
  limit?: number
}

/** Participant entry displayed in the Team view roster. */
export interface BotTeamParticipant {
  botId: string
  name: string
  role: 'leader' | 'member'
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
  /** Derived unique team slug (`@<slug>` without `@`), or `null` if unsluggable/reserved/colliding. */
  slug?: string | null
  /** Team chat mention handle (`@<slug>`), or `null` when unavailable. */
  mention?: string | null
  /** Legacy name/slug collision or unsluggable warning for this participant, when applicable. */
  nameCollisionWarning?: string | null
  /** High-water mark cursor for current members, or `null` if the bot has left/been deleted. */
  highWaterMark: number | null
  leftAt: number | null
}

/** Full paginated Team view payload returned by `bots.getTeam`. */
export interface BotTeamDetail {
  teamId: string
  leaderBotId: string
  participants: BotTeamParticipant[]
  /** Legacy team naming issues (duplicate names/slugs, unsluggable names, reserved slugs, or ID collisions). */
  nameCollisions?: TeamNameCollisionIssue[]
  events: BotTeamEvent[]
  hasMore: boolean
  oldestSeq: number | null
  newestSeq: number | null
  latestSeq: number
  totalEvents: number
}

/** Partitioned participant roster view model for Desktop and Remote Web Team views. */
export interface TeamRosterParticipantsResult<
  T extends Pick<BotTeamParticipant, 'status'> = BotTeamParticipant,
> {
  visibleParticipants: T[]
  liveParticipants: T[]
  deletedParticipants: T[]
  liveCount: number
  deletedCount: number
  hasDeleted: boolean
}

/**
 * Partition team participants into live (`status !== 'left'`) and deleted/left
 * (`status === 'left'`) entries without mutating the input array, preserving relative
 * order within each partition. Hides left participants by default and appends them
 * after live participants when `options?.showDeleted` is true.
 */
export function selectTeamRosterParticipants<
  T extends Pick<BotTeamParticipant, 'status'>,
>(
  participants: readonly T[],
  options?: { showDeleted?: boolean },
): TeamRosterParticipantsResult<T> {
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

/** Live broadcast payload for `bots:team` / `bot.team`. */
export interface BotTeamLiveEventPayload {
  teamId: string
  event: BotTeamEvent
  latestSeq: number
}

export interface BotTeamMemberRef {
  id: string
  name: string
  parentBotId: string | null
}

/**
 * Resolve the flat team ID (root top-level leader bot ID) for `botId`, or `null` if unknown.
 * Walks `parentBotId` safely with cycle protection so callers work identically before or after flattening.
 */
export function resolveBotTeamId(
  botId: string,
  bots: ReadonlyArray<Pick<BotTeamMemberRef, 'id' | 'parentBotId'>>,
): string | null {
  if (!botId) return null
  const byId = new Map<string, Pick<BotTeamMemberRef, 'id' | 'parentBotId'>>()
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

/** Return true iff two distinct or identical existing bots belong to the same flat team. */
export function areBotsInSameTeam(
  botAId: string,
  botBId: string,
  bots: ReadonlyArray<Pick<BotTeamMemberRef, 'id' | 'parentBotId'>>,
): boolean {
  const teamA = resolveBotTeamId(botAId, bots)
  if (!teamA) return false
  const teamB = resolveBotTeamId(botBId, bots)
  return teamB !== null && teamA === teamB
}

/** List all current members (team leader + direct team members) belonging to `teamId`. */
export function listTeamMembers<T extends Pick<BotTeamMemberRef, 'id' | 'parentBotId'>>(
  teamId: string,
  bots: ReadonlyArray<T>,
): T[] {
  return bots.filter((bot) => bot.id === teamId || bot.parentBotId === teamId)
}

export interface MentionCandidate {
  botId: string
  name: string
  handle?: string
}

export type ResolveTeamMentionResult =
  | { ok: true; mention: BotTeamMention }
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
      /** Set when an extracted mention did not match any team member (for scoped visible-set hints). */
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
          let lineEnd = text.indexOf('\n', fenceEnd)
          if (lineEnd < 0) lineEnd = len
          else lineEnd += 1

          let scan = lineEnd
          let closeEnd = len
          while (scan < len) {
            const nextNl = text.indexOf('\n', scan)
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
 * Special unquoted team-chat broadcast mention token (`@all`, case-insensitive).
 * Kept distinct from `isReservedTeamMemberSlug` so adding any future reserved slug
 * never accidentally triggers team broadcast expansion.
 */
export const TEAM_BROADCAST_ALL_TOKEN = 'all'

/** Return true iff `raw` is the reserved `@all` / `all` broadcast token (case-insensitive). */
export function isTeamBroadcastAllToken(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  const stripped = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
  return stripped.toLowerCase() === TEAM_BROADCAST_ALL_TOKEN
}

const TEAM_SLUG_TOKEN_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Resolve a single explicit team mention against current team members using **slug-only**
 * team-chat addressing:
 * - Accepts only ASCII `@<name-slug>` tokens (case-insensitively normalized to lowercase,
 *   e.g. `@QA-Bot` -> `qa-bot`), matching current team members' derived slugs.
 * - Own-slug matching own canonical `botId` resolves normally.
 * - Rejects `@<canonical-id>` (when `id !== slug`), `@<display name>`, and `@"Name With Spaces"`,
 *   guiding senders to the target member's current `@<slug>` without ever suggesting canonical IDs.
 * - Fails atomically with rename guidance for legacy duplicate, unsluggable, reserved, or
 *   ID-colliding team members (no fallback to `@<id>`).
 */
export function resolveExplicitTeamMention(input: {
  rawMention: string
  senderBotId: string
  members: ReadonlyArray<Pick<BotTeamMemberRef, 'id' | 'name'>>
}): ResolveTeamMentionResult {
  const trimmed = input.rawMention.trim()
  if (!trimmed) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a non-empty @<slug> mention.',
    }
  }

  const withoutLeadingAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
  if (!withoutLeadingAt || !withoutLeadingAt.trim()) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a non-empty @<slug> mention.',
    }
  }

  const candidateBody = withoutLeadingAt.trim()
  const isQuoted =
    candidateBody.startsWith('"') && candidateBody.endsWith('"') && candidateBody.length >= 2
  const unquoted = isQuoted ? candidateBody.slice(1, -1).trim() : candidateBody

  if (!unquoted) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a non-empty @<slug> mention.',
    }
  }

  if (!isQuoted && /(?:^|\s|,)@[^\s]/.test(unquoted) && !candidateBody.startsWith('@')) {
    return {
      ok: false,
      code: 'multiple_recipients',
      reason:
        'Only one recipient is allowed per explicit mention target (use inline @<slug> mentions in post_team_message text for multiple recipients).',
    }
  }

  const collisions = findTeamNameCollisions(input.members)
  const senderMember = input.members.find((m) => m.id === input.senderBotId)

  const formatMemberSlugGuidance = (
    member: Pick<BotTeamMemberRef, 'id' | 'name'>,
    rawLabel: string,
    kind: 'canonical_id' | 'quoted' | 'display_name',
  ): ResolveTeamMentionResult => {
    const memberName = member.name?.trim() || member.id
    const memberSlug = deriveBotNameSlug(memberName)
    const memberIssues = collisions.issuesByBotId[member.id] ?? []
    if (memberIssues.length > 0 || !memberSlug || isReservedTeamMemberSlug(memberSlug)) {
      const issueSummary =
        memberIssues[0]?.message ??
        `"${memberName}" does not have a valid unique ASCII @<slug> handle; rename it before mentioning it in team chat.`
      return {
        ok: false,
        code: 'invalid_mention',
        reason: `Team chat mentions accept @<slug> only. ${issueSummary}`,
      }
    }
    if (kind === 'canonical_id') {
      return {
        ok: false,
        code: 'invalid_mention',
        reason: `Team chat mentions accept @<slug> only; "@${rawLabel}" is a canonical bot ID. Mention "${memberName}" as @${memberSlug} instead.`,
      }
    }
    if (kind === 'quoted') {
      return {
        ok: false,
        code: 'invalid_mention',
        reason: `Team chat mentions accept @<slug> only (quoted names are not accepted). Mention "${memberName}" as @${memberSlug} instead.`,
      }
    }
    return {
      ok: false,
      code: 'invalid_mention',
      reason: `Team chat mentions accept @<slug> only; "@${rawLabel}" is not a valid slug. Mention "${memberName}" as @${memberSlug} instead.`,
    }
  }

  const findMembersByLooseInput = (rawText: string): Array<Pick<BotTeamMemberRef, 'id' | 'name'>> => {
    const lower = rawText.toLowerCase()
    const normDisplay = normalizeDisplayNameKey(rawText)
    const derivedInputSlug = deriveBotNameSlug(rawText)
    const matches: Array<Pick<BotTeamMemberRef, 'id' | 'name'>> = []
    const seen = new Set<string>()
    for (const m of input.members) {
      const mName = m.name?.trim() ?? ''
      const mSlug = deriveBotNameSlug(mName)
      if (
        m.id.toLowerCase() === lower ||
        (normDisplay && mName && normalizeDisplayNameKey(mName) === normDisplay) ||
        (derivedInputSlug && mSlug && mSlug === derivedInputSlug)
      ) {
        if (!seen.has(m.id)) {
          seen.add(m.id)
          matches.push(m)
        }
      }
    }
    return matches
  }

  // 1. Quoted display names (`@"Name With Spaces"`) are always rejected in slug-only team chat.
  if (isQuoted) {
    const looseMatches = findMembersByLooseInput(unquoted)
    if (looseMatches.length === 1) {
      const only = looseMatches[0]
      if (only.id === input.senderBotId) {
        const selfSlug = deriveBotNameSlug(only.name)
        return {
          ok: false,
          code: 'self_mention',
          reason: `Self-mention is not allowed: "${only.name || only.id}"${selfSlug ? ` (@${selfSlug})` : ''} cannot mention itself.`,
        }
      }
      return formatMemberSlugGuidance(only, unquoted, 'quoted')
    }
    if (looseMatches.length > 1) {
      const names = looseMatches.map((m) => `"${m.name || m.id}"`).join(', ')
      return {
        ok: false,
        code: 'ambiguous_mention',
        reason: `Team chat mentions accept @<slug> only, and "${unquoted}" matches multiple team members (${names}). Rename the conflicting members so each has a unique @<slug>.`,
        candidates: looseMatches.map((m) => ({ botId: m.id, name: m.name || m.id })),
      }
    }
    return {
      ok: false,
      code: 'invalid_mention',
      reason: `Team chat mentions accept @<slug> only (quoted names like @"${unquoted}" are not accepted). Use list_bots (scope: "team") to see current team member @<slug> handles, or wrap literal @tokens in backticks.`,
      unresolvedLabel: unquoted,
    }
  }

  // 2. Reserved team slugs (such as `@all`) cannot be resolved as a single member mention.
  if (isReservedTeamMemberSlug(unquoted)) {
    const lowerReserved = unquoted.toLowerCase()
    return {
      ok: false,
      code: 'invalid_mention',
      reason:
        lowerReserved === TEAM_BROADCAST_ALL_TOKEN
          ? '"@all" is reserved for team broadcasts and cannot be resolved as a single team member.'
          : `"@${lowerReserved}" is reserved and cannot be resolved as a single team member.`,
    }
  }

  // 3. Valid ASCII slug token (`@<slug>`, case-insensitive).
  const lowerCandidate = unquoted.toLowerCase()
  if (TEAM_SLUG_TOKEN_PATTERN.test(lowerCandidate)) {
    // 3a. Match against ALL current team members' derived slugs (including sender so legacy
    //     leader-vs-member duplicates are caught atomically rather than silently bypassed).
    const slugMatches = input.members.filter((m) => deriveBotNameSlug(m.name) === lowerCandidate)
    if (slugMatches.length > 1) {
      const names = slugMatches.map((m) => `"${m.name || m.id}"`).join(', ')
      return {
        ok: false,
        code: 'ambiguous_mention',
        reason: `Team handle "@${lowerCandidate}" is ambiguous because multiple team members share it (${names}). Rename one of the conflicting members before mentioning them in team chat.`,
        candidates: slugMatches.map((m) => ({ botId: m.id, name: m.name || m.id })),
      }
    }
    if (slugMatches.length === 1) {
      const target = slugMatches[0]
      if (target.id === input.senderBotId) {
        return {
          ok: false,
          code: 'self_mention',
          reason: `Self-mention is not allowed: "${target.name || target.id}" (@${lowerCandidate}) cannot mention itself.`,
        }
      }
      // Check if this member's slug collides with ANOTHER team member's canonical botId (legacy state).
      // Own slug === own canonical botId is explicitly allowed!
      const idCollision = input.members.find(
        (m) => m.id !== target.id && m.id.toLowerCase() === lowerCandidate,
      )
      if (idCollision) {
        return {
          ok: false,
          code: 'ambiguous_mention',
          reason: `Team handle "@${lowerCandidate}" for "${target.name || target.id}" collides with team member "${idCollision.name || idCollision.id}"’s canonical ID. Rename "${target.name || target.id}" before mentioning it in team chat.`,
          candidates: [
            { botId: target.id, name: target.name || target.id },
            { botId: idCollision.id, name: idCollision.name || idCollision.id },
          ],
        }
      }
      return {
        ok: true,
        mention: { botId: target.id, nameAtSend: target.name || target.id },
      }
    }

    // 3b. No member's slug matched — check if the token is a team member's canonical `botId`.
    const idMatch = input.members.find((m) => m.id.toLowerCase() === lowerCandidate)
    if (idMatch) {
      if (idMatch.id === input.senderBotId) {
        const selfSlug = deriveBotNameSlug(idMatch.name)
        return {
          ok: false,
          code: 'self_mention',
          reason: `Self-mention is not allowed: "${idMatch.name || idMatch.id}"${selfSlug ? ` (@${selfSlug})` : ''} cannot mention itself.`,
        }
      }
      return formatMemberSlugGuidance(idMatch, unquoted, 'canonical_id')
    }

    // 3c. Valid slug token not matching any current team member.
    return {
      ok: false,
      code: 'unknown_mention',
      reason: `Unknown team member "@${unquoted}". Team chat mentions accept @<slug> only — use list_bots (scope: "team") to see current team member slugs, or wrap literal @tokens in backticks (e.g. \`@${unquoted}\`).`,
      unresolvedLabel: unquoted,
    }
  }

  // 4. Non-slug token (e.g. `@Display Name`, `@Docs/Wiki`, `@Café-Bot`, `@🔥`): reject with actionable `@<slug>` guidance.
  const looseMatches = findMembersByLooseInput(unquoted)
  if (looseMatches.length === 1) {
    const only = looseMatches[0]
    if (only.id === input.senderBotId) {
      const selfSlug = deriveBotNameSlug(only.name)
      return {
        ok: false,
        code: 'self_mention',
        reason: `Self-mention is not allowed: "${only.name || only.id}"${selfSlug ? ` (@${selfSlug})` : ''} cannot mention itself.`,
      }
    }
    return formatMemberSlugGuidance(only, unquoted, 'display_name')
  }
  if (looseMatches.length > 1) {
    const names = looseMatches.map((m) => `"${m.name || m.id}"`).join(', ')
    return {
      ok: false,
      code: 'ambiguous_mention',
      reason: `Team chat mentions accept @<slug> only, and "@${unquoted}" matches multiple team members (${names}). Rename the conflicting members so each has a unique @<slug>.`,
      candidates: looseMatches.map((m) => ({ botId: m.id, name: m.name || m.id })),
    }
  }

  // Also check if sender matches loosely (redundant guard for clarity).
  if (senderMember && senderMember.name && normalizeDisplayNameKey(senderMember.name) === normalizeDisplayNameKey(unquoted)) {
    const selfSlug = deriveBotNameSlug(senderMember.name)
    return {
      ok: false,
      code: 'self_mention',
      reason: `Self-mention is not allowed: "${senderMember.name}"${selfSlug ? ` (@${selfSlug})` : ''} cannot mention itself.`,
    }
  }

  return {
    ok: false,
    code: 'unknown_mention',
    reason: `Unknown team member "@${unquoted}". Team chat mentions accept @<slug> only — use list_bots (scope: "team") to see current team member slugs, or wrap literal @tokens in backticks (e.g. \`@${unquoted}\`).`,
    unresolvedLabel: unquoted,
  }
}

/**
 * Extract raw `@...` mention labels from message text against current team members.
 *
 * - Skips Markdown inline code spans and fenced code blocks.
 * - Skips email-like patterns and double-`@` prefixes.
 * - Captures quoted `@"Name With Spaces"` so the resolver can reject it with `@<slug>` guidance.
 * - Captures multi-word member display names (longest-first at boundaries) ONLY when the first
 *   token is not itself a valid member slug or reserved `@all`, so `@Docs Worker` is cleanly
 *   rejected with an `@docs-worker` hint while valid `@qa review this` never false-matches `"QA Review"`.
 * - Treats `-` as a non-boundary character so `@qa-helper` never partially matches `@qa`.
 */
export function extractTeamMentionTokens(
  text: string,
  members: ReadonlyArray<Pick<BotTeamMemberRef, 'id' | 'name'>>,
): string[] {
  if (!text.trim()) return []

  const knownMemberSlugs = new Set<string>()
  const multiWordDisplayNamesMap = new Map<string, string>()
  for (const m of members) {
    const nameSlug = deriveBotNameSlug(m.name)
    if (nameSlug && !isReservedTeamMemberSlug(nameSlug)) {
      knownMemberSlugs.add(nameSlug)
    }
    const nameTrimmed = m.name.trim()
    if (nameTrimmed && /\s/.test(nameTrimmed)) {
      multiWordDisplayNamesMap.set(normalizeNameKey(nameTrimmed), nameTrimmed)
    }
  }
  const multiWordDisplayNames = [...multiWordDisplayNamesMap.values()].sort((a, b) => b.length - a.length)

  const foundLabels: string[] = []
  const segments = splitMarkdownCodeSegments(text)

  for (const seg of segments) {
    if (seg.isCode) continue
    const segText = seg.text
    let idx = 0
    while (idx < segText.length) {
      const atPos = segText.indexOf('@', idx)
      if (atPos < 0) break
      if (atPos > 0 && /[\p{L}\p{N}_.+@-]/u.test(segText[atPos - 1])) {
        idx = atPos + 1
        continue
      }

      const after = segText.slice(atPos + 1)
      if (!after || /^\s/.test(after) || after.startsWith('@')) {
        idx = atPos + 1
        continue
      }

      if (after.startsWith('"')) {
        const closeQuote = after.indexOf('"', 1)
        if (closeQuote > 1) {
          foundLabels.push(`"${after.slice(1, closeQuote).trim()}"`)
          idx = atPos + 1 + closeQuote + 1
          continue
        }
      }

      const tokenMatch = /^([^\s,.:;!?()[\]{}<>"']+)/.exec(after)
      const firstTokenLower = tokenMatch ? tokenMatch[1].toLowerCase() : ''
      const firstTokenIsValidSlugOrAll =
        Boolean(firstTokenLower) &&
        (firstTokenLower === TEAM_BROADCAST_ALL_TOKEN ||
          (TEAM_SLUG_TOKEN_PATTERN.test(firstTokenLower) && knownMemberSlugs.has(firstTokenLower)))

      if (!firstTokenIsValidSlugOrAll && multiWordDisplayNames.length > 0) {
        let matchedMultiWord: string | null = null
        for (const displayName of multiWordDisplayNames) {
          const pattern = new RegExp(`^${escapeRegex(displayName)}(?=$|[\\s,.:;!?()\\[\\]{}<>"'])`, 'i')
          const m = pattern.exec(after)
          if (m) {
            matchedMultiWord = displayName
            idx = atPos + 1 + m[0].length
            break
          }
        }
        if (matchedMultiWord) {
          foundLabels.push(matchedMultiWord)
          continue
        }
      }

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

export type ResolveTeamMentionsErrorCode =
  | 'not_found'
  | 'invalid_args'
  | 'self_message'
  | 'access_denied'
  | 'unknown_mention'
  | 'ambiguous_mention'

export type ResolveTeamMentionsResult<T extends BotTeamMemberRef = BotTeamMemberRef> =
  | {
      ok: true
      teamId: string
      mentions: BotTeamMention[]
      targets: T[]
      mentionAll: boolean
    }
  | {
      ok: false
      code: ResolveTeamMentionsErrorCode
      reason: string
      candidates?: MentionCandidate[]
    }

/**
 * Shared multi-mention resolver for `post_team_message` and `respond_to_team_message`.
 *
 * - Extracts zero, one, or more body `@handle` mentions from `text`.
 * - Resolves every mention strictly against current members of the caller's flat team
 *   (`@<canonical-id>` > `@<current-name-slug>` > normalized display name / `@"Name With Spaces"`).
 * - Deduplicates resolved mentions by canonical `bot.id`, preserving first-appearance order.
 * - Rejects self-mentions, unknown `@token`s (with backtick-escaping guidance and scope-first
 *   `Use message_bot...` hints for visible external top-level peers, zero leakage for foreign bots),
 *   and ambiguous mentions (with structured candidate `@<id>` handles), collecting all failures
 *   into one clear error before any mutation occurs.
 * - Allows zero-mention posts (`mentions: []`, `targets: []`).
 */
export function resolveTeamMessageMentions<T extends BotTeamMemberRef>(input: {
  senderBotId: string
  text: string
  allBots: ReadonlyArray<T>
}): ResolveTeamMentionsResult<T> {
  const sender = input.allBots.find((b) => b.id === input.senderBotId)
  if (!sender) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Sender bot "${input.senderBotId}" does not exist.`,
    }
  }
  const teamId = resolveBotTeamId(input.senderBotId, input.allBots)
  if (!teamId) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Team for bot "${input.senderBotId}" does not exist.`,
    }
  }
  const teamMembers = listTeamMembers(teamId, input.allBots)
  const membersById = new Map<string, T>(teamMembers.map((m) => [m.id, m]))
  const foundLabels = extractTeamMentionTokens(input.text, teamMembers)
  if (foundLabels.length === 0) {
    return { ok: true, teamId, mentions: [], targets: [], mentionAll: false }
  }

  let mentionAll = false
  const dedupedMentions: BotTeamMention[] = []
  const dedupedTargets: T[] = []
  const seenBotIds = new Set<string>()
  const errors: Array<{ code: ResolveTeamMentionsErrorCode; reason: string; candidates?: MentionCandidate[] }> = []
  const allCandidates: MentionCandidate[] = []
  const seenCandidateIds = new Set<string>()

  for (const label of foundLabels) {
    // Reserved `@all` broadcast token (unquoted, case-insensitive) expands specifically for
    // `'all'` to all other current team members using canonical bot IDs.
    if (!label.startsWith('"') && label.toLowerCase() === TEAM_BROADCAST_ALL_TOKEN) {
      mentionAll = true
      const otherMembers = teamMembers.filter((member) => member.id !== input.senderBotId)
      if (otherMembers.length === 0) {
        errors.push({
          code: 'invalid_args',
          reason:
            'Cannot use @all broadcast: this team has no other current members. Omit @all to post a silent team update, or add team members first.',
        })
        continue
      }
      for (const member of otherMembers) {
        if (!seenBotIds.has(member.id)) {
          seenBotIds.add(member.id)
          dedupedMentions.push({ botId: member.id, nameAtSend: member.name || member.id })
          dedupedTargets.push(member)
        }
      }
      continue
    }

    const resolved = resolveExplicitTeamMention({
      rawMention: label,
      senderBotId: input.senderBotId,
      members: teamMembers,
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

    if (
      resolved.code === 'unknown_mention' ||
      (resolved.code === 'invalid_mention' && resolved.unresolvedLabel)
    ) {
      const scoped = resolveBotTarget({
        callerBotId: input.senderBotId,
        ref: resolved.unresolvedLabel ?? label,
        bots: input.allBots,
        scope: 'team_message',
        allowDisplayName: true,
      })
      if (!scoped.ok && scoped.code === 'access_denied') {
        errors.push({ code: 'access_denied', reason: scoped.reason })
        continue
      }
      errors.push({
        code: resolved.code === 'unknown_mention' ? 'unknown_mention' : 'invalid_args',
        reason: resolved.reason,
      })
      continue
    }

    const mappedCode: ResolveTeamMentionsErrorCode =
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
    teamId,
    mentions: dedupedMentions,
    targets: dedupedTargets,
    mentionAll,
  }
}

export interface ValidatedTeamPostArgs {
  text: string
  attachments?: readonly unknown[]
  replyToSeq?: number
}

/**
 * Shared argument validator for `post_team_message`, used identically by tool handlers
 * and `beforeToolCall` policy pre-checks.
 * Rejects removed v1 recipient properties (`botId`, `mention`, `recipientBotId`).
 */
export function validateTeamPostArgs(
  rawArgs: unknown,
  options?: { maxAttachments?: number },
): { ok: true; value: ValidatedTeamPostArgs } | { ok: false; code: 'invalid_args'; reason: string } {
  const params = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}

  const removedRecipientKeys = ['botId', 'mention', 'recipientBotId'].filter(
    (key) => Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined,
  )
  if (removedRecipientKeys.length > 0) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: `post_team_message does not accept removed recipient parameter(s) (${removedRecipientKeys.join(', ')}). Address team members inline in text using @<slug> mentions (or @all to broadcast to every other teammate) and/or pass replyToSeq to reply to an existing team message.`,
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
        reason: 'Invalid replyToSeq: provide a positive integer team event seq.',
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

export interface ValidatedRespondToTeamArgs {
  noResponse: boolean
  text?: string
  attachments?: readonly unknown[]
}

/**
 * Shared argument validator for `respond_to_team_message`, used identically by tool handlers
 * and `beforeToolCall` policy pre-checks.
 * Rejects `replyToSeq`, `botId`, `mention`, and `recipientBotId` explicitly.
 */
export function validateRespondToTeamArgs(
  rawArgs: unknown,
  options?: { maxAttachments?: number },
): { ok: true; value: ValidatedRespondToTeamArgs } | { ok: false; code: 'invalid_args'; reason: string } {
  const params = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}

  const disallowedKeys = ['replyToSeq', 'botId', 'mention', 'recipientBotId'].filter(
    (key) => Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined,
  )
  if (disallowedKeys.length > 0) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: `respond_to_team_message does not accept ${disallowedKeys.join(', ')}. It automatically replies to the triggering team event seq (and addresses any inline @<slug> mentions or @all broadcast in text). To reply to a different team event, use post_team_message.`,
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
 * Extract and resolve a single mention from message text.
 * Delegates to `extractTeamMentionTokens` and rejects multi-recipient mentions.
 */
export function resolveTeamMentionFromText(input: {
  text: string
  senderBotId: string
  members: ReadonlyArray<Pick<BotTeamMemberRef, 'id' | 'name'>>
}): ResolveTeamMentionResult {
  const text = input.text
  if (!text.trim()) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'Provide a @<handle> or @<name> mention in message text.',
    }
  }

  const foundLabels = extractTeamMentionTokens(text, input.members)
  if (foundLabels.length === 0) {
    return {
      ok: false,
      code: 'invalid_mention',
      reason: 'No @<handle> or @<name> mention found in message text.',
    }
  }

  const distinctTargets = new Map<string, BotTeamMention>()
  for (const label of foundLabels) {
    const resolved = resolveExplicitTeamMention({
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
          'Multiple distinct recipients detected in text; use resolveTeamMessageMentions for multi-mention delivery.',
      }
    }
  }

  const [only] = distinctTargets.values()
  return { ok: true, mention: only }
}

/**
 * Single-target resolver for team messaging.
 *
 * - Resolves `mention`, `botId`, or inline `@...` text mentions strictly within the caller's
 *   flat team first (canonical ID -> current name slug -> normalized display name).
 * - When both `mention` and `botId` are passed, verifies they resolve to the same canonical bot.
 * - Only when not found in the team, checks the caller's other already-visible set
 *   (top-level peers) to provide a helpful `Use message_bot...` hint.
 * - Never leaks invisible foreign team members.
 */
export function resolveTeamMessageTarget<T extends BotTeamMemberRef>(input: {
  senderBotId: string
  targetBotId?: string
  mention?: string
  text: string
  allBots: ReadonlyArray<T>
}):
  | {
      ok: true
      teamId: string
      target: T
      mention: BotTeamMention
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
  const teamId = resolveBotTeamId(input.senderBotId, input.allBots)
  if (!teamId) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Team for bot "${input.senderBotId}" does not exist.`,
    }
  }
  const teamMembers = listTeamMembers(teamId, input.allBots)

  const rawTargetId = typeof input.targetBotId === 'string' ? input.targetBotId.trim() : ''
  const rawMention = typeof input.mention === 'string' ? input.mention.trim() : ''

  const resolveSingleExplicit = (
    rawRef: string,
  ):
    | { ok: true; target: T; mention: BotTeamMention }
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
    const explicit = resolveExplicitTeamMention({
      rawMention: rawRef,
      senderBotId: input.senderBotId,
      members: teamMembers,
    })
    if (explicit.ok) {
      const target = teamMembers.find((m) => m.id === explicit.mention.botId)!
      return { ok: true, target, mention: explicit.mention }
    }
    if (explicit.code === 'unknown_mention') {
      const scoped = resolveBotTarget({
        callerBotId: input.senderBotId,
        ref: explicit.unresolvedLabel ?? rawRef,
        bots: input.allBots,
        scope: 'team_message',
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
        reason: `Conflicting targets: botId "${rawTargetId}" (${formatBotHandle(resolvedBotId.target.id)}) does not match mention "${rawMention}" (${formatBotHandle(resolvedMention.target.id)}). Only one recipient is allowed per explicit target.`,
      }
    }
    return {
      ok: true,
      teamId,
      target: resolvedMention.target,
      mention: resolvedMention.mention,
    }
  }

  if (rawMention || rawTargetId) {
    const resolved = resolveSingleExplicit(rawMention || rawTargetId)
    if (!resolved.ok) return resolved
    return {
      ok: true,
      teamId,
      target: resolved.target,
      mention: resolved.mention,
    }
  }

  const fromText = resolveTeamMentionFromText({
    text: input.text,
    senderBotId: input.senderBotId,
    members: teamMembers,
  })
  if (fromText.ok) {
    const target = teamMembers.find((m) => m.id === fromText.mention.botId)!
    return { ok: true, teamId, target, mention: fromText.mention }
  }
  if (fromText.code === 'unknown_mention' && fromText.unresolvedLabel) {
    const scoped = resolveBotTarget({
      callerBotId: input.senderBotId,
      ref: fromText.unresolvedLabel,
      bots: input.allBots,
      scope: 'team_message',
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

/** Projected read-time attribution for a team event participant or mention. */
export interface ProjectedTeamMemberIdentity {
  botId: string
  displayName: string
  /** Current derived team slug (or snapshot fallback slug when deleted), or `null` if unsluggable/reserved. */
  slug: string | null
  /** Primary team-chat attribution label: `@<slug>` when available, else display name or `@<botId>`. */
  mention: string
  /** True when `botId` is no longer present in `currentNameById` (deleted/left member). */
  deleted: boolean
}

/**
 * Resolve the current display name for a stored mention or actor, falling back to the
 * immutable snapshot captured when the event was persisted (rename-safe and delete-safe).
 */
export function resolveTeamDisplayName(
  botId: string,
  nameAtSend: string,
  currentNameById: ReadonlyMap<string, string>,
): string {
  const current = currentNameById.get(botId)?.trim()
  if (current) return current
  return nameAtSend.trim() || botId
}

/**
 * Resolve the current derived team slug for a stored mention or actor, falling back to
 * `deriveBotNameSlug(nameAtSend)` for deleted/left members, or `null` when unsluggable/reserved.
 */
export function resolveTeamMemberSlug(
  botId: string,
  nameAtSend: string,
  currentNameById: ReadonlyMap<string, string>,
): string | null {
  const displayName = resolveTeamDisplayName(botId, nameAtSend, currentNameById)
  const derived = deriveBotNameSlug(displayName)
  if (derived && !isReservedTeamMemberSlug(derived)) return derived
  return null
}

/**
 * Project a team event participant/mention to its current `@<slug>` attribution (with
 * snapshot fallback for deleted/left members and display-name/`@<botId>` fallback when unsluggable).
 */
export function resolveTeamMemberAttribution(
  botId: string,
  nameAtSend: string,
  currentNameById: ReadonlyMap<string, string>,
): ProjectedTeamMemberIdentity {
  const deleted = !currentNameById.has(botId)
  const displayName = resolveTeamDisplayName(botId, nameAtSend, currentNameById)
  const slug = resolveTeamMemberSlug(botId, nameAtSend, currentNameById)
  const mention = slug ? `@${slug}` : (displayName.trim() || formatBotHandle(botId))
  return { botId, displayName, slug, mention, deleted }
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
export function projectTeamMessageText(
  text: string,
  mentions: readonly BotTeamMention[],
  currentNameById: ReadonlyMap<string, string>,
): string {
  const segments = splitMarkdownCodeSegments(text)
  const boundaryLookahead = '(?=$|[\\s,.:;!?()\\[\\]{}<>"\'])'
  const prefixBoundary = '(^|[^\\p{L}\\p{N}_.+@-])'

  for (const mention of mentions) {
    const displayName = resolveTeamDisplayName(mention.botId, mention.nameAtSend, currentNameById)
    const oldName = mention.nameAtSend?.trim() ?? ''
    if (!oldName || displayName === oldName) continue

    const canonicalIdLower = mention.botId.trim().toLowerCase()
    const oldSlug = deriveBotNameSlug(oldName)
    const newSlug = deriveBotNameSlug(displayName)
    const slugReplacement =
      newSlug && !isReservedTeamMemberSlug(newSlug) ? `@${newSlug}` : formatBotHandle(mention.botId)
    const quotedReplacement = /\s/.test(displayName) ? `@"${displayName}"` : `@${displayName}`

    const quotedOldRe = new RegExp(`@"${escapeRegex(oldName)}"`, 'gi')
    const oldNameLower = oldName.toLowerCase()
    const oldNameEqualsId = oldNameLower === canonicalIdLower
    const oldSlugEqualsId = oldSlug !== null && oldSlug === canonicalIdLower
    const oldSlugReserved = oldSlug !== null && isReservedTeamMemberSlug(oldSlug)
    const oldNameReserved = isReservedTeamMemberSlug(oldNameLower)
    const oldSlugEqualsOldNameLower = oldSlug !== null && oldSlug === oldNameLower

    for (const seg of segments) {
      if (seg.isCode) continue
      let chunk = seg.text

      chunk = chunk.replace(quotedOldRe, () => quotedReplacement)

      if (oldSlugEqualsOldNameLower) {
        if (!oldNameEqualsId && !oldNameReserved) {
          const singleTokenRe = new RegExp(
            `${prefixBoundary}@(${escapeRegex(oldName)})${boundaryLookahead}`,
            'giu',
          )
          chunk = chunk.replace(singleTokenRe, (_full, lead: string, matched: string) => {
            if (matched === oldSlug) {
              return `${lead}${slugReplacement}`
            }
            return `${lead}@${displayName}`
          })
        }
      } else {
        if (!oldNameEqualsId && !oldNameReserved) {
          const bareOldRe = new RegExp(
            `${prefixBoundary}@${escapeRegex(oldName)}${boundaryLookahead}`,
            'giu',
          )
          chunk = chunk.replace(bareOldRe, (_full, lead: string) => `${lead}@${displayName}`)
        }
        if (oldSlug && !oldSlugEqualsId && !oldSlugReserved) {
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
export function resolveTeamEventMentionsForDisplay(
  payload: Pick<TeamMessagePostedPayload, 'mentions' | 'recipientBotId'>,
): BotTeamMention[] {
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
const TEAM_PREVIEW_CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

/** Build a bounded, sanitized single-line preview excerpt for `replyToPreview`. */
export function makeTeamReplyPreview(
  text: string,
  attachments?: readonly BotTeamAttachmentMeta[],
  maxChars = BOT_TEAM_REPLY_PREVIEW_MAX_CHARS,
): string {
  const cleaned = text
    .replace(TEAM_PREVIEW_CONTROL_CHARS_RE, ' ')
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

/** Extract plain searchable text from a team event for persistent SQLite FTS5 indexing (`bot_team_events_fts`). */
export function extractTeamEventSearchText(event: BotTeamEvent): string {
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
      if (event.payload.mentionAll) {
        parts.push('@all', 'all')
      }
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
      if (event.payload.responseTeamSeq) parts.push(`#${event.payload.responseTeamSeq}`)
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
    case 'team.created': {
      pushIdentity(event.payload.leaderBotId, event.payload.leaderName)
      break
    }
  }

  return parts.join('\n')
}

/** Return a single-line human summary for any team event (for BotTeamSummary / bot-list UI previews). */
export function formatTeamEventSummary(
  event: BotTeamEvent,
  currentNameById: ReadonlyMap<string, string> = new Map(),
): string {
  switch (event.type) {
    case 'team.created': {
      const leader = resolveTeamMemberAttribution(
        event.payload.leaderBotId,
        event.payload.leaderName,
        currentNameById,
      )
      return `Team created by ${leader.mention}`
    }
    case 'bot.joined': {
      const member = resolveTeamMemberAttribution(event.payload.botId, event.payload.botName, currentNameById)
      return event.payload.role === 'leader' ? `${member.mention} joined as team leader` : `${member.mention} joined the team`
    }
    case 'bot.left': {
      const member = resolveTeamMemberAttribution(event.payload.botId, event.payload.botName, currentNameById)
      return `${member.mention} left the team (${event.payload.reason})`
    }
    case 'bot.renamed': {
      const prevSlug = deriveBotNameSlug(event.payload.previousName)
      const nextSlug = deriveBotNameSlug(event.payload.newName)
      const prevLabel =
        prevSlug && !isReservedTeamMemberSlug(prevSlug)
          ? `${event.payload.previousName} (@${prevSlug})`
          : event.payload.previousName
      const nextLabel =
        nextSlug && !isReservedTeamMemberSlug(nextSlug)
          ? `${event.payload.newName} (@${nextSlug})`
          : event.payload.newName
      return `${prevLabel} renamed to ${nextLabel}`
    }
    case 'message.posted': {
      const sender = resolveTeamMemberAttribution(
        event.payload.senderBotId,
        event.payload.senderNameAtSend,
        currentNameById,
      )
      const displayMentions = resolveTeamEventMentionsForDisplay(event.payload)
      const mentionNames = displayMentions.map(
        (m) => resolveTeamMemberAttribution(m.botId, m.nameAtSend, currentNameById).mention,
      )
      const replyPrefix =
        typeof event.payload.replyToSeq === 'number' ? ` ↩ #${event.payload.replyToSeq}` : ''
      const mentionPrefix = event.payload.mentionAll
        ? mentionNames.length > 0
          ? ` → @all (${mentionNames.join(', ')})`
          : ' → @all'
        : mentionNames.length > 0
          ? ` → ${mentionNames.join(', ')}`
          : ''
      const body = projectTeamMessageText(event.payload.text, event.payload.mentions, currentNameById)
        .replace(/\s+/g, ' ')
        .trim()
      const preview = body.length > 140 ? `${body.slice(0, 139).trimEnd()}…` : body
      return `${sender.mention}${replyPrefix}${mentionPrefix}: ${preview || '(attachment)'}`
    }
    case 'bot.turn.settled': {
      const bot = resolveTeamMemberAttribution(event.payload.botId, event.payload.botNameAtSend, currentNameById)
      const body = (event.payload.summary || event.payload.error || '').replace(/\s+/g, ' ').trim()
      const preview = body.length > 140 ? `${body.slice(0, 139).trimEnd()}…` : body
      const verb = event.payload.status === 'error' ? 'ended with error' : 'settled'
      return preview ? `${bot.mention} ${verb}: ${preview}` : `${bot.mention} ${verb}`
    }
  }
}

export interface FormattedTeamEventForTool {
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
 * Render a full rename-projected team event for `read_team` and `get_team_event` tool text output.
 * Supports deterministic character-offset chunking for oversized events with a `get_team_event` hint.
 */
export function formatTeamEventForReadTool(
  event: BotTeamEvent,
  currentNameById: ReadonlyMap<string, string> = new Map(),
  options?: { offset?: number; maxChars?: number },
): FormattedTeamEventForTool {
  const ts = new Date(event.at).toISOString()
  const maxChars =
    typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars) && options.maxChars >= 1
      ? Math.floor(options.maxChars)
      : undefined

  if (event.type === 'message.posted') {
    const sender = resolveTeamMemberAttribution(
      event.payload.senderBotId,
      event.payload.senderNameAtSend,
      currentNameById,
    )
    const senderLabel = sender.slug
      ? `${sender.mention} (${sender.displayName})`
      : `${sender.displayName} (${formatBotHandle(event.payload.senderBotId)})`
    const displayMentions = resolveTeamEventMentionsForDisplay(event.payload)
    const mentionList = displayMentions.map((m) => {
      const attr = resolveTeamMemberAttribution(m.botId, m.nameAtSend, currentNameById)
      return attr.slug ? attr.mention : `${attr.mention} (${formatBotHandle(m.botId)})`
    })
    const replyPart =
      typeof event.payload.replyToSeq === 'number'
        ? (() => {
            const replyAuthor = event.payload.replyToAuthorBotId
              ? resolveTeamMemberAttribution(
                  event.payload.replyToAuthorBotId,
                  event.payload.replyToAuthorNameAtSend ?? event.payload.replyToAuthorBotId,
                  currentNameById,
                ).mention
              : event.payload.replyToAuthorNameAtSend?.trim() || ''
            return replyAuthor
              ? ` (reply to #${event.payload.replyToSeq} by ${replyAuthor})`
              : ` (reply to #${event.payload.replyToSeq})`
          })()
        : ''
    const mentionPart = event.payload.mentionAll
      ? mentionList.length > 0
        ? ` → @all (${mentionList.join(', ')})`
        : ' → @all'
      : mentionList.length > 0
        ? ` → ${mentionList.join(', ')}`
        : ''
    const header = `#${event.seq} [message.posted] (${ts}) ${senderLabel}${replyPart}${mentionPart}`

    const projectedText = projectTeamMessageText(event.payload.text, event.payload.mentions, currentNameById)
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
        `[Truncated: chars ${safeOffset}–${nextOffset} of ${totalChars}. Call get_team_event({ seq: ${event.seq}, offset: ${nextOffset}, maxChars: ${limit} }) for more.]`,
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
    const bot = resolveTeamMemberAttribution(event.payload.botId, event.payload.botNameAtSend, currentNameById)
    const botLabel = bot.slug
      ? `${bot.mention} (${bot.displayName})`
      : `${bot.displayName} (${formatBotHandle(event.payload.botId)})`
    const verb = event.payload.status === 'error' ? 'ended with error' : 'settled'
    const outcomeTag = event.payload.responseOutcome ? ` [${event.payload.responseOutcome}]` : ''
    const respSeqTag =
      typeof event.payload.responseTeamSeq === 'number' ? ` (response #${event.payload.responseTeamSeq})` : ''
    const fullContent = [event.payload.summary, event.payload.error].filter(Boolean).join(' — ').trim()
    const totalChars = fullContent.length
    const safeOffset = Math.max(0, Math.min(totalChars, Math.floor(options?.offset ?? 0)))
    const limit = maxChars ?? Math.max(1, totalChars)
    const returnedContent = maxChars !== undefined ? fullContent.slice(safeOffset, safeOffset + limit) : fullContent.slice(safeOffset)
    const hasMore = safeOffset + returnedContent.length < totalChars
    const truncated = safeOffset > 0 || hasMore
    const nextOffset = hasMore ? safeOffset + returnedContent.length : null
    const header = `#${event.seq} [bot.turn.settled] (${ts}) ${botLabel} ${verb}${outcomeTag}${respSeqTag}`
    const lines = [returnedContent ? `${header}: ${returnedContent}` : header]
    if (hasMore && nextOffset !== null) {
      lines.push(
        `[Truncated: chars ${safeOffset}–${nextOffset} of ${totalChars}. Call get_team_event({ seq: ${event.seq}, offset: ${nextOffset}, maxChars: ${limit} }) for more.]`,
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

  const summary = formatTeamEventSummary(event, currentNameById)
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

/** Check whether a team event matches a UI event category filter. */
export function matchesTeamEventFilter(
  event: Pick<BotTeamEvent, 'type'>,
  filter: BotTeamEventFilter = 'all',
): boolean {
  if (filter === 'all') return true
  if (filter === 'messages') return event.type === 'message.posted'
  return event.type !== 'message.posted'
}

/**
 * Check whether a team event matches a case-insensitive UI search query.
 * Matches display names, message text/summaries, canonical IDs, `@<id>`, and `@<name-slug>`
 * (with optional single leading `@` stripped).
 */
export function matchesTeamEventSearch(
  event: BotTeamEvent,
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

  const summary = formatTeamEventSummary(event, currentNameById).toLowerCase()
  if (summary.includes(needle)) return true
  if (event.type.toLowerCase().includes(needle)) return true
  if (matchesIdentity(currentNameById.get(event.actorBotId), event.actorBotId)) return true
  switch (event.type) {
    case 'message.posted':
      return (
        Boolean(event.payload.mentionAll && (needle === '@all' || needle === 'all')) ||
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
    case 'team.created':
      return (
        matchesIdentity(event.payload.leaderName, event.payload.leaderBotId) ||
        matchesIdentity(currentNameById.get(event.payload.leaderBotId), event.payload.leaderBotId)
      )
  }
}
