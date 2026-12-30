/**
 * Unified `@handle` bot reference layer and single shared target resolver.
 *
 * Pure module free of Node, Electron, and DOM APIs so main-process tools,
 * policy pre-checks, channel helpers, Desktop renderer, and Remote Web share
 * identical handle derivation, precedence, ambiguity/shadowing, and scope-first
 * resolution semantics.
 *
 * Storage/reference separation:
 * - Persisted `id`, DB keys, home dirs, `botId` fields, channel events, tasks,
 *   waits, guards, and media URLs stay unprefixed canonical `bot.id`.
 * - `@<canonical-id>` (stable, rename-proof) and `@<name-slug>` (dynamic from
 *   current display name via shared `slug()`) are reference syntax for tools,
 *   text, and presentation.
 */
import { slug } from './slug'

export interface BotHandleNode {
  id: string
  name?: string
  parentBotId: string | null
}

export type BotHandleAliasKind = 'id' | 'name_slug' | 'display_name'

export interface BotHandleMetadata {
  /** Always `"@<canonical-id>"`. */
  handle: string
  /**
   * Unambiguous, unshadowed `"@<name-slug>"` derived from the bot's current display name,
   * or `null` when `slug(name)` is empty, shadowed by another visible bot's canonical ID,
   * or ambiguous with another visible bot's name slug.
   */
  nameHandle: string | null
  /** Unambiguous, unshadowed resolvable `@...` handles for this caller/scope (deduplicated). */
  handles: string[]
  /** True when `slug(name)` is non-empty and equals another visible bot's canonical ID. */
  nameHandleShadowed: boolean
  /** True when `slug(name)` is non-empty, not shadowed, and collides with another visible bot's name slug. */
  nameHandleAmbiguous: boolean
}

export interface BotTargetCandidate {
  botId: string
  name: string
  handle: string
}

export type BotTargetScope =
  | 'direct_message'
  | 'channel_message'
  | 'owner_manage'
  | 'stop_sub_bot'
  | 'inspect_channel'
  | 'visible'

export type BotHandleMetadataScope =
  | 'channel'
  | 'children'
  | 'descendants'
  | 'peers'
  | 'all'
  | 'inspect_channel'
  | 'owner_manage'
  | 'direct_message'
  | 'visible'

export interface BotHandleScopeCandidates<T extends BotHandleNode = BotHandleNode> {
  candidates: T[]
  extraShadowIds: string[]
}

export type ResolveBotTargetErrorCode =
  | 'invalid_args'
  | 'not_found'
  | 'self_target'
  | 'ambiguous_target'
  | 'access_denied'

export type ResolveBotTargetVisibleHintKind =
  | 'use_channel'
  | 'use_direct'
  | 'use_get_bot'
  | 'owner_only'
  | 'self_only'

export type ResolveBotTargetResult<T extends BotHandleNode = BotHandleNode> =
  | {
      ok: true
      bot: T
      botId: string
      handle: string
      aliasKind: BotHandleAliasKind
      isSelf: boolean
    }
  | {
      ok: false
      code: ResolveBotTargetErrorCode
      reason: string
      candidates?: BotTargetCandidate[]
      visibleHintKind?: ResolveBotTargetVisibleHintKind
    }

const SLUG_TOKEN_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Derive a bot's dynamic name slug from its current display name using the shared `slug()`
 * normalization (NFKD accent stripping, lowercase, non-alphanumeric runs -> `-`, trim).
 * Never truncates to 64 chars (display names are already capped at 80 chars).
 * Returns `null` when `slug(name)` is empty (e.g. emoji-only or CJK-only names).
 */
export function deriveBotNameSlug(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null
  const normalized = slug(name)
  return normalized.length > 0 ? normalized : null
}

/** Format a canonical bot ID as its stable `@<id>` handle. */
export function formatBotHandle(botId: string): string {
  const trimmed = botId.trim()
  if (!trimmed) return ''
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`
}

/** Format a bot's current display name as `@<name-slug>`, or `null` when its slug is empty. */
export function formatBotNameHandle(name: string | null | undefined): string | null {
  const nameSlug = deriveBotNameSlug(name)
  return nameSlug ? `@${nameSlug}` : null
}

/**
 * Format a bot's advertised handle pair for text presentation:
 * - `"@software-architect / @mottled-crab"` when both nameHandle and handle exist and differ
 * - `"@mottled-crab"` when nameHandle is null (empty, shadowed, or ambiguous) or equals handle
 */
export function formatBotHandleDisplay(
  bot: { id: string; name?: string | null },
  metadata?: Pick<BotHandleMetadata, 'handle' | 'nameHandle'>,
): string {
  const handle = metadata?.handle || formatBotHandle(bot.id)
  const nameHandle = metadata !== undefined ? metadata.nameHandle : formatBotNameHandle(bot.name)
  if (nameHandle && nameHandle.toLowerCase() !== handle.toLowerCase()) {
    return `${nameHandle} / ${handle}`
  }
  return handle
}

export interface ParsedBotTargetInput {
  raw: string
  stripped: string
  hadLeadingAt: boolean
  normalizedLower: string
  normalizedSlug: string
}

/**
 * Parse a lenient typed `botId` / handle input:
 * trims outer whitespace, strips at most one leading `@`, and prepares case-insensitive
 * and NFKD-normalized forms. Rejects non-strings, blank inputs, and bare `"@"`.
 */
export function parseBotTargetInput(
  raw: unknown,
  options?: { defaultToSelf?: boolean },
): { ok: true; value: ParsedBotTargetInput } | { ok: false; reason: string } {
  const invalidReason = options?.defaultToSelf
    ? 'Invalid "botId": provide a non-empty bot ID or @handle string, or omit "botId" to target yourself.'
    : 'Invalid "botId": provide a non-empty bot ID or @handle string.'
  if (typeof raw !== 'string') {
    return { ok: false, reason: invalidReason }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, reason: invalidReason }
  }
  const hadLeadingAt = trimmed.startsWith('@')
  const stripped = hadLeadingAt ? trimmed.slice(1) : trimmed
  if (!stripped || !stripped.trim()) {
    return { ok: false, reason: invalidReason }
  }
  const normalizedLower = stripped.toLowerCase()
  const normalizedSlug = stripped
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
  return {
    ok: true,
    value: {
      raw: trimmed,
      stripped,
      hadLeadingAt,
      normalizedLower,
      normalizedSlug,
    },
  }
}

function normalizeDisplayNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

function resolveChannelIdInternal(
  botId: string,
  bots: ReadonlyArray<Pick<BotHandleNode, 'id' | 'parentBotId'>>,
): string | null {
  if (!botId) return null
  const byId = new Map<string, Pick<BotHandleNode, 'id' | 'parentBotId'>>()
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

/**
 * Return every bot visible to `callerBotId` (including self), preserving list order:
 * - Every bot sees itself and all top-level bots.
 * - Top-level caller: self + own direct sub-bots + other top-level peer bots (never foreign sub-bots).
 * - Sub-bot caller: same-channel members (owner + self + fellow direct sub-bots) + all other top-level bots
 *   (deduplicated, preserving list order; never foreign sub-bots).
 */
export function listVisibleBotsForCaller<T extends BotHandleNode>(
  callerBotId: string,
  bots: ReadonlyArray<T>,
): T[] {
  const caller = bots.find((b) => b.id === callerBotId)
  if (!caller) return []
  const callerChannelId = resolveChannelIdInternal(caller.id, bots)
  if (caller.parentBotId !== null) {
    return bots.filter(
      (b) =>
        b.parentBotId === null ||
        b.id === caller.id ||
        (callerChannelId !== null && (b.id === callerChannelId || b.parentBotId === callerChannelId)),
    )
  }
  return bots.filter((b) => b.parentBotId === null || b.parentBotId === caller.id)
}

/**
 * Return the unfiltered handle-metadata candidate universe and any shadow-only canonical IDs
 * for an operation scope, matching the paired tool's exact resolution behavior:
 * - `'channel'` / `'inspect_channel'`: other channel members, with `caller.id` shadow-only.
 * - `'children'` / `'descendants'` / `'owner_manage'`: caller + owned direct sub-bots (`selfAllowed: true`).
 * - `'peers'` / `'direct_message'`: caller's non-self `direct_message` permitted set, with `caller.id` shadow-only.
 * - `'all'` / `'visible'`: all visible bots (`listVisibleBotsForCaller`, including `caller`).
 */
export function listHandleScopeCandidates<T extends BotHandleNode>(
  callerBotId: string,
  bots: ReadonlyArray<T>,
  scope: BotHandleMetadataScope,
): BotHandleScopeCandidates<T> {
  const caller = bots.find((b) => b.id === callerBotId)
  if (!caller) {
    return { candidates: [], extraShadowIds: [] }
  }
  const callerIsSubBot = caller.parentBotId !== null
  const callerChannelId = resolveChannelIdInternal(caller.id, bots)

  switch (scope) {
    case 'channel':
    case 'inspect_channel': {
      const otherChannelMembers = callerChannelId
        ? bots.filter(
            (b) => b.id !== caller.id && (b.id === callerChannelId || b.parentBotId === callerChannelId),
          )
        : []
      return { candidates: otherChannelMembers, extraShadowIds: [caller.id] }
    }
    case 'children':
    case 'descendants':
    case 'owner_manage': {
      const owned = callerIsSubBot ? [caller] : bots.filter((b) => b.id === caller.id || b.parentBotId === caller.id)
      return { candidates: owned, extraShadowIds: [] }
    }
    case 'peers':
    case 'direct_message': {
      const permittedNonSelf = callerIsSubBot
        ? bots.filter((b) => b.parentBotId === null)
        : bots.filter((b) => b.id !== caller.id && (b.parentBotId === null || b.parentBotId === caller.id))
      return { candidates: permittedNonSelf, extraShadowIds: [caller.id] }
    }
    case 'all':
    case 'visible': {
      return { candidates: listVisibleBotsForCaller(caller.id, bots), extraShadowIds: [] }
    }
  }
}

/**
 * Compute additive handle presentation metadata (`handle`, `nameHandle`, `handles`,
 * `nameHandleShadowed`, `nameHandleAmbiguous`) for `target` strictly within `scopeCandidates`
 * (plus optional `extraShadowIds` such as `caller.id` on non-self scopes).
 *
 * - Shadowed alias: `slug(target.name)` equals another in-scope bot's canonical ID (or an `extraShadowId`) ->
 *   `nameHandle: null`, `nameHandleShadowed: true`, omitted from `handles`.
 * - Ambiguous alias: `slug(target.name)` collides with another in-scope bot's name slug ->
 *   `nameHandle: null`, `nameHandleAmbiguous: true`, omitted from `handles`.
 * - Empty slug (e.g. emoji/CJK-only name) -> `nameHandle: null`, only `@<id>` in `handles`.
 * - Own-ID match (`slug(target.name) === target.id`) -> canonical ID wins unambiguously;
 *   `nameHandle: "@<id>"`, `handles: ["@<id>"]` (deduplicated).
 */
export function computeBotHandleMetadata(
  target: Pick<BotHandleNode, 'id' | 'name'>,
  scopeCandidates: ReadonlyArray<Pick<BotHandleNode, 'id' | 'name'>>,
  options?: { extraShadowIds?: ReadonlyArray<string> },
): BotHandleMetadata {
  const handle = formatBotHandle(target.id)
  const targetIdLower = target.id.toLowerCase()
  const rawSlug = deriveBotNameSlug(target.name)

  if (!rawSlug) {
    return {
      handle,
      nameHandle: null,
      handles: [handle],
      nameHandleShadowed: false,
      nameHandleAmbiguous: false,
    }
  }

  if (rawSlug === targetIdLower) {
    return {
      handle,
      nameHandle: handle,
      handles: [handle],
      nameHandleShadowed: false,
      nameHandleAmbiguous: false,
    }
  }

  let shadowed = false
  let ambiguous = false
  if (options?.extraShadowIds) {
    for (const shadowId of options.extraShadowIds) {
      const lower = shadowId.toLowerCase()
      if (lower === targetIdLower) continue
      if (lower === rawSlug) {
        shadowed = true
        break
      }
    }
  }
  if (!shadowed) {
    for (const other of scopeCandidates) {
      if (other.id === target.id) continue
      if (other.id.toLowerCase() === rawSlug) {
        shadowed = true
        break
      }
      const otherSlug = deriveBotNameSlug(other.name)
      if (otherSlug === rawSlug) {
        ambiguous = true
      }
    }
  }

  if (shadowed) {
    return {
      handle,
      nameHandle: null,
      handles: [handle],
      nameHandleShadowed: true,
      nameHandleAmbiguous: false,
    }
  }

  if (ambiguous) {
    return {
      handle,
      nameHandle: null,
      handles: [handle],
      nameHandleShadowed: false,
      nameHandleAmbiguous: true,
    }
  }

  const nameHandle = `@${rawSlug}`
  return {
    handle,
    nameHandle,
    handles: [nameHandle, handle],
    nameHandleShadowed: false,
    nameHandleAmbiguous: false,
  }
}

type CandidateMatchResult<T extends BotHandleNode> =
  | { status: 'matched'; bot: T; aliasKind: BotHandleAliasKind }
  | { status: 'ambiguous'; matches: T[]; aliasKind: 'name_slug' | 'display_name' }
  | { status: 'none' }

/**
 * Match a parsed reference against `candidates` with strict precedence:
 * 1. Exact canonical bot ID match (case-insensitive) — always wins, prevents hijacking/DoS.
 * 2. Current name slug match (case-insensitive + NFKD, valid slug token).
 * 3. Optional normalized display name match (for channel mentions, preserving `@"Name"` / `@Name`).
 */
export function matchBotCandidatesByRef<T extends BotHandleNode>(
  parsed: ParsedBotTargetInput,
  candidates: ReadonlyArray<T>,
  options?: { allowDisplayName?: boolean },
): CandidateMatchResult<T> {
  // 1. Exact canonical ID match wins unconditionally.
  for (const bot of candidates) {
    if (bot.id.toLowerCase() === parsed.normalizedLower) {
      return { status: 'matched', bot, aliasKind: 'id' }
    }
  }

  // 2. Current name slug match.
  if (parsed.normalizedSlug && SLUG_TOKEN_PATTERN.test(parsed.normalizedSlug)) {
    const slugMatches: T[] = []
    for (const bot of candidates) {
      const botSlug = deriveBotNameSlug(bot.name)
      if (botSlug && botSlug === parsed.normalizedSlug) {
        slugMatches.push(bot)
      }
    }
    if (slugMatches.length === 1) {
      return { status: 'matched', bot: slugMatches[0], aliasKind: 'name_slug' }
    }
    if (slugMatches.length > 1) {
      return { status: 'ambiguous', matches: slugMatches, aliasKind: 'name_slug' }
    }
  }

  // 3. Optional normalized display name match (channel mentions).
  if (options?.allowDisplayName) {
    const stripped = parsed.stripped.trim()
    const unquoted =
      stripped.startsWith('"') && stripped.endsWith('"') && stripped.length >= 2
        ? stripped.slice(1, -1).trim()
        : stripped
    const displayKey = normalizeDisplayNameKey(unquoted)
    if (displayKey) {
      const displayMatches: T[] = []
      for (const bot of candidates) {
        if (bot.name && normalizeDisplayNameKey(bot.name) === displayKey) {
          displayMatches.push(bot)
        }
      }
      if (displayMatches.length === 1) {
        return { status: 'matched', bot: displayMatches[0], aliasKind: 'display_name' }
      }
      if (displayMatches.length > 1) {
        return { status: 'ambiguous', matches: displayMatches, aliasKind: 'display_name' }
      }
    }
  }

  return { status: 'none' }
}

function formatBotLabelWithHandle(bot: BotHandleNode): string {
  const handle = formatBotHandle(bot.id)
  return bot.name ? `"${bot.name}" (${handle})` : handle
}

function formatAllowedOwnerTargetsHint(
  caller: BotHandleNode,
  ownedSubBots: ReadonlyArray<BotHandleNode>,
): string {
  const callerLabel = formatBotLabelWithHandle(caller)
  if (caller.parentBotId !== null) {
    return `Allowed target: self (${callerLabel}).`
  }
  if (ownedSubBots.length === 0) {
    return `Allowed target: self (${callerLabel}); this bot has no direct sub-bots.`
  }
  const preview = ownedSubBots
    .slice(0, 10)
    .map((c) => formatBotLabelWithHandle(c))
    .join(', ')
  const suffix = ownedSubBots.length > 10 ? `, …and ${ownedSubBots.length - 10} more` : ''
  return `Allowed targets: self (${formatBotHandle(caller.id)}) or owned direct sub-bots: ${preview}${suffix}.`
}

function formatSelfTargetError(scope: BotTargetScope, caller: BotHandleNode): string {
  const handle = formatBotHandle(caller.id)
  switch (scope) {
    case 'direct_message':
      return 'Bot-to-bot message refused: a bot cannot send a message to itself.'
    case 'channel_message':
      return `Self-mention is not allowed: "${caller.name || caller.id}" (${handle}) cannot mention itself.`
    case 'stop_sub_bot':
      return `Cannot stop self (${handle}). Only direct sub-bots may be stopped by the channel owner.`
    case 'inspect_channel':
      return `Cannot inspect self (${handle}). Specify another channel member’s @handle or botId.`
    default:
      return `Cannot target self (${handle}).`
  }
}

/**
 * Single shared bot target resolver enforcing scope-before-resolution security:
 *
 * 1. Resolves `@<id>`, bare `<id>`, `@<name-slug>`, or bare `<name-slug>` strictly within
 *    the caller's permitted target set for `scope` (plus self checks for clear self-errors).
 * 2. Precedence: canonical ID > current name slug (> optional display name for channel mentions).
 * 3. Multiple matches return `ambiguous_target` with candidate `@<ids>`.
 * 4. Only if not found in the permitted set, checks the caller's OTHER already-visible set
 *    to return helpful cross-tool routing hints (`access_denied`).
 * 5. Never consults invisible bots (foreign channels' sub-bots, or peers outside a sub-bot's
 *    channel); anything outside the caller's visible universe returns generic `not_found`
 *    without leaking names, IDs, or existence.
 */
export function resolveBotTarget<T extends BotHandleNode>(input: {
  callerBotId: string
  ref: unknown
  bots: ReadonlyArray<T>
  scope: BotTargetScope
  defaultToSelf?: boolean
  allowDisplayName?: boolean
}): ResolveBotTargetResult<T> {
  const caller = input.bots.find((b) => b.id === input.callerBotId)
  if (!caller) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Caller bot "${input.callerBotId}" does not exist.`,
    }
  }

  if (input.defaultToSelf && (input.ref === undefined || input.ref === null)) {
    return {
      ok: true,
      bot: caller,
      botId: caller.id,
      handle: formatBotHandle(caller.id),
      aliasKind: 'id',
      isSelf: true,
    }
  }

  const parsedResult = parseBotTargetInput(input.ref, { defaultToSelf: input.defaultToSelf })
  if (!parsedResult.ok) {
    return {
      ok: false,
      code: 'invalid_args',
      reason: parsedResult.reason,
    }
  }
  const parsed = parsedResult.value

  const callerIsSubBot = caller.parentBotId !== null
  const callerChannelId = resolveChannelIdInternal(caller.id, input.bots)
  const channelMembers = callerChannelId
    ? input.bots.filter((b) => b.id === callerChannelId || b.parentBotId === callerChannelId)
    : [caller]
  const directSubBots = callerIsSubBot ? [] : input.bots.filter((b) => b.parentBotId === caller.id)
  const allTopLevelBots = input.bots.filter((b) => b.parentBotId === null)
  const externalTopLevelPeers = input.bots.filter(
    (b) => b.parentBotId === null && b.id !== caller.id && b.id !== callerChannelId,
  )
  const otherChannelMembers = channelMembers.filter((b) => b.id !== caller.id)
  const siblingSubBots = callerIsSubBot
    ? otherChannelMembers.filter((b) => b.parentBotId !== null)
    : []

  let selfAllowed: boolean
  let permittedTargets: T[]
  let otherVisible: T[]
  let visibleHintKind: ResolveBotTargetVisibleHintKind | undefined

  switch (input.scope) {
    case 'direct_message':
      selfAllowed = false
      permittedTargets = callerIsSubBot
        ? allTopLevelBots
        : [...directSubBots, ...externalTopLevelPeers]
      otherVisible = callerIsSubBot ? siblingSubBots : []
      visibleHintKind = callerIsSubBot ? 'use_channel' : undefined
      break
    case 'channel_message':
      selfAllowed = false
      permittedTargets = otherChannelMembers
      otherVisible = externalTopLevelPeers
      visibleHintKind = 'use_direct'
      break
    case 'owner_manage':
      selfAllowed = true
      permittedTargets = callerIsSubBot ? [caller] : [caller, ...directSubBots]
      otherVisible = callerIsSubBot ? [...otherChannelMembers, ...externalTopLevelPeers] : externalTopLevelPeers
      visibleHintKind = callerIsSubBot ? 'self_only' : 'owner_only'
      break
    case 'stop_sub_bot':
      selfAllowed = false
      permittedTargets = callerIsSubBot ? [] : directSubBots
      otherVisible = callerIsSubBot ? [...otherChannelMembers, ...externalTopLevelPeers] : externalTopLevelPeers
      visibleHintKind = 'owner_only'
      break
    case 'inspect_channel':
      selfAllowed = false
      permittedTargets = otherChannelMembers
      otherVisible = externalTopLevelPeers
      visibleHintKind = 'use_get_bot'
      break
    case 'visible':
      selfAllowed = true
      permittedTargets = listVisibleBotsForCaller(caller.id, input.bots)
      otherVisible = []
      break
  }

  // Step 1: On non-self scopes, exact canonical caller ID always resolves to self_target first.
  if (!selfAllowed && caller.id.toLowerCase() === parsed.normalizedLower) {
    return {
      ok: false,
      code: 'self_target',
      reason: formatSelfTargetError(input.scope, caller),
    }
  }

  // Step 2: Resolve strictly inside the permitted target set (non-self when selfAllowed is false).
  const primaryMatch = matchBotCandidatesByRef(parsed, permittedTargets, {
    allowDisplayName: input.allowDisplayName,
  })

  if (primaryMatch.status === 'matched') {
    return {
      ok: true,
      bot: primaryMatch.bot,
      botId: primaryMatch.bot.id,
      handle: formatBotHandle(primaryMatch.bot.id),
      aliasKind: primaryMatch.aliasKind,
      isSelf: primaryMatch.bot.id === caller.id,
    }
  }

  if (primaryMatch.status === 'ambiguous') {
    const candidates: BotTargetCandidate[] = primaryMatch.matches.map((m) => ({
      botId: m.id,
      name: m.name || m.id,
      handle: formatBotHandle(m.id),
    }))
    const formatted = candidates.map((c) => `"${c.name}" (${c.handle})`).join(', ')
    const exampleHandle = candidates[0]?.handle ?? '@<id>'
    return {
      ok: false,
      code: 'ambiguous_target',
      reason: `Ambiguous bot target "${parsed.raw}" matches multiple bots: ${formatted}. Disambiguate using a stable handle (e.g. ${exampleHandle}).`,
      candidates,
    }
  }

  // Step 3: On non-self scopes, fall back to matching the caller's own name slug/display name.
  if (!selfAllowed) {
    const selfNameMatch = matchBotCandidatesByRef(parsed, [caller], {
      allowDisplayName: input.allowDisplayName,
    })
    if (selfNameMatch.status === 'matched') {
      return {
        ok: false,
        code: 'self_target',
        reason: formatSelfTargetError(input.scope, caller),
      }
    }
  }

  // Step 4: Check only the caller's OTHER already-visible set for helpful cross-tool hints.
  if (otherVisible.length > 0) {
    const hintMatch = matchBotCandidatesByRef(parsed, otherVisible, {
      allowDisplayName: input.allowDisplayName,
    })
    if (hintMatch.status === 'matched' || hintMatch.status === 'ambiguous') {
      const targetDesc =
        hintMatch.status === 'matched'
          ? formatBotLabelWithHandle(hintMatch.bot)
          : hintMatch.matches.map((m) => formatBotLabelWithHandle(m)).join(', ')

      switch (input.scope) {
        case 'direct_message': {
          const parentHandle = caller.parentBotId ? formatBotHandle(caller.parentBotId) : 'its channel owner'
          return {
            ok: false,
            code: 'access_denied',
            visibleHintKind,
            reason: `Access denied: sub-bot "${caller.name || caller.id}" can only send direct messages via message_bot to its channel owner (${parentHandle}) or top-level peer bots, not sibling sub-bot ${targetDesc}. Use post_channel_message for channel communication.`,
          }
        }
        case 'channel_message':
          return {
            ok: false,
            code: 'access_denied',
            visibleHintKind,
            reason: `Access denied: ${targetDesc} is not a member of this channel. Use message_bot to message another top-level peer bot.`,
          }
        case 'owner_manage': {
          const allowedHint = formatAllowedOwnerTargetsHint(caller, directSubBots)
          if (callerIsSubBot) {
            return {
              ok: false,
              code: 'access_denied',
              visibleHintKind,
              reason: `Access denied: sub-bot ${formatBotLabelWithHandle(caller)} can only manage itself, not ${targetDesc}. ${allowedHint}`,
            }
          }
          return {
            ok: false,
            code: 'access_denied',
            visibleHintKind,
            reason: `Access denied: cannot manage ${targetDesc} because it is not a direct sub-bot owned by this bot. ${allowedHint}`,
          }
        }
        case 'stop_sub_bot':
          if (callerIsSubBot) {
            return {
              ok: false,
              code: 'access_denied',
              visibleHintKind,
              reason: 'Access denied: sub-bots cannot stop other bots. Only the channel owner may stop sub-bots.',
            }
          }
          return {
            ok: false,
            code: 'access_denied',
            visibleHintKind,
            reason: `Access denied: cannot stop ${targetDesc} because it is not a sub-bot in this channel.`,
          }
        case 'inspect_channel':
          return {
            ok: false,
            code: 'access_denied',
            visibleHintKind,
            reason: `Access denied: cannot inspect ${targetDesc} because it is not a member of this channel. Use get_bot to inspect visible peer bots.`,
          }
      }
    }
  }

  // Step 3: Outside the caller's visible universe (or nonexistent) -> generic not_found (zero leakage).
  switch (input.scope) {
    case 'visible':
      return {
        ok: false,
        code: 'not_found',
        reason: `Bot "${parsed.raw}" was not found or is not visible to this bot.`,
      }
    case 'owner_manage':
      return {
        ok: false,
        code: 'not_found',
        reason: `Target bot "${parsed.raw}" was not found or is not accessible. ${formatAllowedOwnerTargetsHint(caller, directSubBots)}`,
      }
    case 'channel_message':
      return {
        ok: false,
        code: 'not_found',
        reason: `Unknown channel member "${parsed.raw}". Use list_bots (scope: "channel") to see current channel members.`,
      }
    default:
      return {
        ok: false,
        code: 'not_found',
        reason: `Target bot "${parsed.raw}" was not found or is not visible to this bot.`,
      }
  }
}
