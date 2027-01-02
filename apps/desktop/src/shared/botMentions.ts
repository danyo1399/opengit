/**
 * Pure shared team `@<slug>` mention parsing, validation, `@all` broadcast
 * expansion, rename-safe display projection, and Markdown code-segment
 * splitting helpers.
 *
 * Consumed by both flat Bot Teams chat (via backwards-compatible re-exports in
 * `botTeams.ts`) and Team Cards comment mentions (`botCards.ts`,
 * `botTeamCards.ts`, Desktop `BotBoardsView.tsx`, and Remote Web
 * `BoardsSubView.tsx`) so mention syntax, validation, and projection rules
 * never diverge.
 *
 * Pure module free of Node, Electron, and DOM APIs with zero circular imports
 * into `botTeams.ts` or `botCards.ts`.
 */
import {
  deriveBotNameSlug,
  findTeamNameCollisions,
  formatBotHandle,
  isReservedTeamMemberSlug,
  normalizeDisplayNameKey,
  resolveBotTarget,
} from './botHandles'

/** Default maximum woken/mentioned recipients per team post or card comment (fan-out cap). */
export const DEFAULT_BOT_TEAM_MAX_FANOUT = 10

/** Structured rename-safe mention stored inside `message.posted` and `comment.added` events. */
export interface BotTeamMention {
  botId: string
  nameAtSend: string
}

/** Minimal team-member shape needed for team resolution and mention parsing. */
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

/**
 * Segment produced by `splitMarkdownCodeSegments`.
 * Exported so other code-aware reference scanners (e.g. board-prefixed card keys)
 * can share the exact same Markdown code-span/fence segmentation without transforming code.
 */
export interface MarkdownTextSegment {
  text: string
  isCode: boolean
}

/**
 * Split Markdown text into non-code and code segments (fenced ``` / ~~~ blocks and inline
 * backtick code spans) so mention extraction, rename projection, and reference scanning
 * never corrupt code.
 */
export function splitMarkdownCodeSegments(text: string): MarkdownTextSegment[] {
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
 * Special unquoted team broadcast mention token (`@all`, case-insensitive).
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
 * team addressing:
 * - Accepts only ASCII `@<name-slug>` tokens (case-insensitively normalized to lowercase,
 *   e.g. `@QA-Bot` -> `qa-bot`), matching current team members' derived slugs.
 * - Own-slug matching own canonical `botId` resolves normally.
 * - Rejects `@<canonical-id>` (when `id !== slug`), `@<display name>`, and `@"Name With Spaces"`,
 *   guiding senders to the target member's current `@<slug>` without ever suggesting canonical IDs.
 * - Fails atomically with rename guidance for legacy duplicate, unsluggable, reserved, or
 *   ID-colliding team members (no fallback to `@<id>`).
 * - When `senderBotId` is `null` (human-owner author), no bot self-mention restriction applies.
 */
export function resolveExplicitTeamMention(input: {
  rawMention: string
  senderBotId: string | null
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
  const senderMember = input.senderBotId
    ? input.members.find((m) => m.id === input.senderBotId)
    : undefined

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

  // 1. Quoted display names (`@"Name With Spaces"`) are always rejected in slug-only team mentions.
  if (isQuoted) {
    const looseMatches = findMembersByLooseInput(unquoted)
    if (looseMatches.length === 1) {
      const only = looseMatches[0]
      if (input.senderBotId !== null && only.id === input.senderBotId) {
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
      if (input.senderBotId !== null && target.id === input.senderBotId) {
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
      if (input.senderBotId !== null && idMatch.id === input.senderBotId) {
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
    if (input.senderBotId !== null && only.id === input.senderBotId) {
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
  if (
    senderMember &&
    senderMember.name &&
    normalizeDisplayNameKey(senderMember.name) === normalizeDisplayNameKey(unquoted)
  ) {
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
 * Extract raw `@...` mention labels from message or comment text against current team members.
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
 *   using slug-only addressing (plus `@all` broadcast expansion).
 * - Deduplicates resolved mentions by canonical `bot.id`, preserving first-appearance order.
 * - Rejects self-mentions, unknown `@token`s (with backtick-escaping guidance and scope-first
 *   `Use message_bot...` hints for visible external top-level peers, zero leakage for foreign bots),
 *   and ambiguous mentions, collecting all failures into one clear error before any mutation occurs.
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

export type ResolveTeamCardCommentMentionsErrorCode =
  | 'invalid_args'
  | 'self_message'
  | 'access_denied'
  | 'unknown_mention'
  | 'ambiguous_mention'
  | 'fanout_cap'

export type ResolveTeamCardCommentMentionsResult<
  T extends Pick<BotTeamMemberRef, 'id' | 'name'> = Pick<BotTeamMemberRef, 'id' | 'name'>,
> =
  | {
      ok: true
      mentions: BotTeamMention[]
      targets: T[]
      mentionAll: boolean
    }
  | {
      ok: false
      code: ResolveTeamCardCommentMentionsErrorCode
      reason: string
      candidates?: MentionCandidate[]
    }

/**
 * Shared mention resolver for Team Card comments (bot and human-owner authors).
 *
 * - Shares identical `@<slug>` extraction, code-span/fence preservation, email/double-`@`
 *   ignoring, strict slug-only validation, legacy collision/unsluggable rejection, and
 *   canonical `{ botId, nameAtSend }` deduplication with team chat.
 * - `@all` expansion:
 *   - Bot authors: expands to all OTHER active team members excluding self (rejected on a solo team).
 *   - Human-owner authors (`actorKind === 'user'`): expands to ALL active team bots (leader +
 *     direct sub-bots; valid even on a solo-leader team), with no bot self-mention restriction.
 * - Enforces `maxFanout` (default `DEFAULT_BOT_TEAM_MAX_FANOUT = 10`) strictly on the
 *   deduplicated mentioned recipients resolved from comment text (independent of passive watchers).
 */
export function resolveTeamCardCommentMentions<
  T extends Pick<BotTeamMemberRef, 'id' | 'name'>,
>(input: {
  actorKind: 'bot' | 'user'
  senderBotId: string | null
  text: string
  teamMembers: ReadonlyArray<T>
  allBots?: ReadonlyArray<BotTeamMemberRef>
  maxFanout?: number
}): ResolveTeamCardCommentMentionsResult<T> {
  const senderBotId = input.actorKind === 'bot' ? input.senderBotId : null
  const membersById = new Map<string, T>(input.teamMembers.map((m) => [m.id, m]))
  const foundLabels = extractTeamMentionTokens(input.text, input.teamMembers)
  if (foundLabels.length === 0) {
    return { ok: true, mentions: [], targets: [], mentionAll: false }
  }

  let mentionAll = false
  const dedupedMentions: BotTeamMention[] = []
  const dedupedTargets: T[] = []
  const seenBotIds = new Set<string>()
  const errors: Array<{
    code: ResolveTeamCardCommentMentionsErrorCode
    reason: string
    candidates?: MentionCandidate[]
  }> = []
  const allCandidates: MentionCandidate[] = []
  const seenCandidateIds = new Set<string>()

  for (const label of foundLabels) {
    if (!label.startsWith('"') && label.toLowerCase() === TEAM_BROADCAST_ALL_TOKEN) {
      mentionAll = true
      const eligibleMembers =
        senderBotId !== null
          ? input.teamMembers.filter((member) => member.id !== senderBotId)
          : [...input.teamMembers]
      if (eligibleMembers.length === 0) {
        errors.push({
          code: 'invalid_args',
          reason:
            senderBotId !== null
              ? 'Cannot use @all broadcast: this team has no other active members. Omit @all to post a comment without mentioning teammates, or add team members first.'
              : 'Cannot use @all broadcast: this team has no active bot members to mention.',
        })
        continue
      }
      for (const member of eligibleMembers) {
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
      senderBotId,
      members: input.teamMembers,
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
      senderBotId !== null &&
      input.allBots &&
      (resolved.code === 'unknown_mention' ||
        (resolved.code === 'invalid_mention' && resolved.unresolvedLabel))
    ) {
      const scoped = resolveBotTarget({
        callerBotId: senderBotId,
        ref: resolved.unresolvedLabel ?? label,
        bots: input.allBots,
        scope: 'team_message',
        allowDisplayName: true,
      })
      if (!scoped.ok && scoped.code === 'access_denied') {
        errors.push({ code: 'access_denied', reason: scoped.reason })
        continue
      }
    }

    const mappedCode: ResolveTeamCardCommentMentionsErrorCode =
      resolved.code === 'self_mention'
        ? 'self_message'
        : resolved.code === 'ambiguous_mention'
          ? 'ambiguous_mention'
          : resolved.code === 'unknown_mention'
            ? 'unknown_mention'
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

  const maxFanout =
    typeof input.maxFanout === 'number' && Number.isFinite(input.maxFanout) && input.maxFanout >= 0
      ? Math.floor(input.maxFanout)
      : DEFAULT_BOT_TEAM_MAX_FANOUT
  if (dedupedMentions.length > maxFanout) {
    return {
      ok: false,
      code: 'fanout_cap',
      reason: `Comment mention fan-out limit exceeded (${dedupedMentions.length} mentioned recipients; maximum is ${maxFanout} per comment). Use targeted @<slug> mentions instead of @all or narrow the recipients.`,
    }
  }

  return {
    ok: true,
    mentions: dedupedMentions,
    targets: dedupedTargets,
    mentionAll,
  }
}

/** Projected read-time attribution for a team event participant or mention. */
export interface ProjectedTeamMemberIdentity {
  botId: string
  displayName: string
  /** Current derived team slug (or snapshot fallback slug when deleted), or `null` if unsluggable/reserved. */
  slug: string | null
  /** Primary team attribution label: `@<slug>` when available, else display name or `@<botId>`. */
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
 * Project a `message.posted` or `comment.added` text body so `@"Old Name"`, `@OldName`,
 * and `@<old-name-slug>` mentions render with the recipient's current bot name / name slug
 * (falling back to `nameAtSend` if deleted).
 *
 * - Never mutates the stored event or comment body.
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
