/**
 * Sub-bots and monitoring: parentage helpers, depth/descendant guardrails,
 * owner-target authorization, notify-on-settle summary formatting, and the six
 * `agent-management` tools registered into `BotToolRegistry`:
 * - `create_bot(name, about, model?, backend?, harnessId?, reasoningEffort?)` — depth-capped
 * - `update_bot(botId?, ...)` — self or team-leader-direct-member profile/appearance/model/CLI/MCP update
 * - `bot_status(botId)` — inspect same-team member state (running/idle/last message/unread)
 * - `list_bots(scope?, search?, section?)` — list/discover visible bots with section, kind/parent, and about preview metadata
 * - `get_bot(botId)` — inspect full public profile (full about, section, kind/parent, relationship) and status for any visible bot
 * - `stop_bot(botId)` — abort a live direct team member run (team-leader-only)
 */
import { toolSummary } from '../shared/agentChat'
import {
  ANTIGRAVITY_CLI_REASONING_EFFORTS,
  areBotsInSameTeam,
  BOT_AVATAR_COLOR_IDS,
  BOT_AVATAR_KINDS,
  BOT_UNGROUPED_SECTION_NAME,
  botNameLengthError,
  computeBotHandleMetadata,
  DEFAULT_BOT_MAX_SUB_BOT_DEPTH,
  deriveBotNameSlug,
  findTeamNameCollisions,
  formatBotHandleDisplay,
  isReservedTeamMemberSlug,
  isValidBotAvatarColor,
  isValidBotAvatarKind,
  listHandleScopeCandidates,
  listTeamMembers,
  listVisibleBotsForCaller,
  resolveBotTeamId,
  resolveBotTarget,
  resolveEffectiveBotSection,
  validateBotAvatarEmoji,
  validateCliBotModel,
  validateCliBotReasoningEffort,
  type BotAvatarColorId,
  type BotAvatarKind,
  type BotBackendKind,
  type BotCliHarnessId,
  type BotGroup,
  type BotHandleMetadata,
  type BotKind,
  type BotTargetCandidate,
  type ResolvedBotSection,
  type TeamMemberNameValidationErrorCode,
  type TeamNameCollisionIssue,
} from '../shared/bots'

export { BOT_UNGROUPED_SECTION_NAME, resolveEffectiveBotSection, type BotKind, type ResolvedBotSection }
import { validReasoningEffort } from '../shared/settings'
import type { AiModelRef, AiReasoningEffort } from '../shared/types'
import {
  BOT_CREATE_FORBIDDEN_OVERRIDE_KEYS,
  BOT_UPDATE_FORBIDDEN_TEMPLATE_KEYS,
  validateBotInstructions,
  type BotAssignedBotTemplateSummary,
  type BotTemplateProvenance,
} from '../shared/botTemplates'
import type { BotTool, BotToolContext, BotToolRegistry } from './botToolRegistry'
import { redact } from './logFile'

export const BOT_SUB_BOT_TOOL_NAMES: readonly string[] = [
  'list_bot_templates',
  'create_bot',
  'update_bot',
  'bot_status',
  'list_bots',
  'get_bot',
  'stop_bot',
]

export interface BotParentageNode {
  id: string
  name?: string
  parentBotId: string | null
}

export type BotCreationCheckResult =
  | { allowed: true; callerDepth: number; nextDepth: number }
  | { allowed: false; code: 'not_found' | 'depth_cap'; reason: string }

export type BotAccessCheckResult =
  | { allowed: true }
  | { allowed: false; code: 'not_found' | 'access_denied'; reason: string }

export type BotOwnerTargetResult<T extends BotParentageNode = BotParentageNode> =
  | { allowed: true; targetBotId: string; isSelf: boolean; target: T }
  | {
      allowed: false
      code: 'invalid_args' | 'not_found' | 'access_denied' | 'ambiguous_target'
      reason: string
      candidates?: BotTargetCandidate[]
      conflict?: TeamNameConflictDetails
    }

/**
 * Shared owner-target authorization helper (FR-2, FR-8, TR-1, TR-4, #204):
 * - Omitted/null `requestedTargetBotId` defaults to `callerBotId` (self).
 * - Accepts `@<id>`, `@<name-slug>`, bare `<id>`, and bare `<name-slug>` via `resolveBotTarget`.
 * - Self is always allowed (for both top-level bots and sub-bots).
 * - Top-level bots may also target their own direct sub-bots (`target.parentBotId === callerBotId`).
 * - Sub-bots may NEVER target parent, sibling, peer, or any other bot.
 * - Top-level bots may NEVER target peer top-level bots or another team's direct members.
 * - Scope-before-resolution security: out-of-scope invisible bots return generic `not_found`
 *   without leaking names or IDs; visible non-owned bots return `access_denied` with allowed hints.
 */
export function resolveOwnedTargetBot<T extends BotParentageNode>(
  callerBotId: string,
  requestedTargetBotId: unknown,
  bots: ReadonlyArray<T>,
): BotOwnerTargetResult<T> {
  const resolved = resolveBotTarget({
    callerBotId,
    ref: requestedTargetBotId,
    bots,
    scope: 'owner_manage',
    defaultToSelf: true,
  })
  if (!resolved.ok) {
    return {
      allowed: false,
      code: resolved.code === 'self_target' ? 'access_denied' : resolved.code,
      reason: resolved.reason,
      ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
    }
  }
  return {
    allowed: true,
    targetBotId: resolved.botId,
    isSelf: resolved.isSelf,
    target: resolved.bot,
  }
}

function buildNodeMap(bots: ReadonlyArray<BotParentageNode>): Map<string, BotParentageNode> {
  const map = new Map<string, BotParentageNode>()
  for (const bot of bots) map.set(bot.id, bot)
  return map
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

/**
 * Compute a bot's nesting depth in the parentage tree:
 * `0` for top-level bots, `1` for children, `2` for grandchildren, etc.
 * Returns `-1` when `botId` is not found (or if a corrupted parent cycle prevents resolution).
 */
export function getBotDepth(botId: string, bots: ReadonlyArray<BotParentageNode>): number {
  const byId = buildNodeMap(bots)
  let current = byId.get(botId)
  if (!current) return -1

  let depth = 0
  const visited = new Set<string>([current.id])
  while (current.parentBotId) {
    if (visited.has(current.parentBotId)) return -1
    const parent = byId.get(current.parentBotId)
    if (!parent) break
    visited.add(parent.id)
    depth++
    current = parent
  }
  return depth
}

/**
 * Return true iff `candidateId` is a strict descendant of `ancestorId`
 * (walking `parentBotId` upward safely against corrupted cycles).
 */
export function isDescendantBot(
  ancestorId: string,
  candidateId: string,
  bots: ReadonlyArray<BotParentageNode>,
): boolean {
  if (!ancestorId || !candidateId || ancestorId === candidateId) return false
  const byId = buildNodeMap(bots)
  let current = byId.get(candidateId)
  if (!current) return false

  const visited = new Set<string>([current.id])
  while (current.parentBotId) {
    if (current.parentBotId === ancestorId) return true
    if (visited.has(current.parentBotId)) return false
    const parent = byId.get(current.parentBotId)
    if (!parent) return false
    visited.add(parent.id)
    current = parent
  }
  return false
}

export type ListBotsScope = 'team' | 'children' | 'descendants' | 'peers' | 'all'

const LIST_BOTS_SCOPES: readonly ListBotsScope[] = ['team', 'children', 'descendants', 'peers', 'all']

export const LIST_BOTS_ABOUT_PREVIEW_MAX_CHARS = 500

const BOT_LIST_CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

function sanitizeInlineListText(value: string): string {
  return value.replace(BOT_LIST_CONTROL_CHARS_RE, '').replace(/\s+/g, ' ').trim()
}

export interface BotAboutPreview {
  about: string
  aboutTruncated: boolean
}

/**
 * Normalize a bot's full stored `about` text without length truncation
 * (normalizes CRLF line breaks, strips disallowed control characters, and trims outer whitespace).
 */
export function normalizeBotFullAbout(rawAbout: string | null | undefined): string {
  return (typeof rawAbout === 'string' ? rawAbout : '')
    .replace(/\r\n?/g, '\n')
    .replace(BOT_LIST_CONTROL_CHARS_RE, '')
    .trim()
}

/**
 * Sanitize and cap a bot's `about` text into a bounded preview (default 500 chars).
 * Sets `aboutTruncated: true` only when normalized content exceeds `maxChars`.
 */
export function formatBotAboutPreview(
  rawAbout: string | null | undefined,
  maxChars: number = LIST_BOTS_ABOUT_PREVIEW_MAX_CHARS,
): BotAboutPreview {
  const cap = Math.max(1, Math.floor(maxChars))
  const normalized = normalizeBotFullAbout(rawAbout)
  if (normalized.length <= cap) {
    return { about: normalized, aboutTruncated: false }
  }
  return {
    about: `${normalized.slice(0, Math.max(1, cap - 1)).trimEnd()}…`,
    aboutTruncated: true,
  }
}

export interface BotParentMetadata {
  botKind: BotKind
  parentBotId: string | null
  parentBotName: string | null
}

/**
 * Derive explicit bot kind (`top-level` vs `sub-bot`) and live-resolved parent name
 * from the profile's current bot map. Falls back to `parentBotName: null` when the
 * parent record is missing or unresolvable.
 */
export function resolveBotParentMetadata<T extends BotParentageNode>(
  bot: T,
  botsById: ReadonlyMap<string, T>,
): BotParentMetadata {
  if (bot.parentBotId === null) {
    return { botKind: 'top-level', parentBotId: null, parentBotName: null }
  }
  const parent = botsById.get(bot.parentBotId)
  const parentBotName =
    parent && typeof parent.name === 'string'
      ? sanitizeInlineListText(parent.name) || null
      : null
  return {
    botKind: 'sub-bot',
    parentBotId: bot.parentBotId,
    parentBotName,
  }
}

export interface NormalizedListBotsFilters {
  search?: string
  searchTerms: string[]
  section?: string
}

/** Validate and normalize optional `search` and `section` filters for `list_bots`. */
export function resolveListBotsFilters(args: {
  search?: unknown
  section?: unknown
}): { ok: true; filters: NormalizedListBotsFilters } | { ok: false; reason: string } {
  let search: string | undefined
  let searchTerms: string[] = []
  if (args.search !== undefined && args.search !== null) {
    if (typeof args.search !== 'string') {
      return { ok: false, reason: 'Invalid "search" filter: expected a string.' }
    }
    const normalized = args.search.trim().replace(/\s+/g, ' ')
    if (normalized) {
      search = normalized
      searchTerms = normalized.toLowerCase().split(' ')
    }
  }

  let section: string | undefined
  if (args.section !== undefined && args.section !== null) {
    if (typeof args.section !== 'string') {
      return { ok: false, reason: 'Invalid "section" filter: expected a string.' }
    }
    const trimmed = args.section.trim()
    if (trimmed) {
      section = trimmed
    }
  }

  return {
    ok: true,
    filters: {
      ...(search ? { search } : {}),
      searchTerms,
      ...(section ? { section } : {}),
    },
  }
}

/** Case-insensitive exact match against effective section name (custom name or `Ungrouped`) or custom section ID. */
export function matchesBotSectionFilter(resolved: ResolvedBotSection, sectionFilter: string): boolean {
  const query = sectionFilter.trim().toLowerCase()
  if (!query) return true
  if (resolved.section.toLowerCase() === query) return true
  if (resolved.sectionId !== null && resolved.sectionId.toLowerCase() === query) return true
  return false
}

/**
 * Case-insensitive multi-term AND search over bot name, full stored `about`, bot ID,
 * and derived `@<name-slug>` / `@<id>` handles.
 * Never searches rules, skills, routines, workflows, tasks, attachments, or parent names.
 */
export function matchesBotSearchTerms(
  bot: { id: string; name: string; about?: string | null },
  terms: readonly string[],
): boolean {
  if (terms.length === 0) return true
  const nameLower = (bot.name ?? '').toLowerCase()
  const aboutLower = (bot.about ?? '').toLowerCase()
  const idLower = (bot.id ?? '').toLowerCase()
  const slugLower = deriveBotNameSlug(bot.name) ?? ''
  return terms.every((term) => {
    const stripped = term.startsWith('@') && term.length > 1 ? term.slice(1) : term
    const slugTerm = stripped
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
    return (
      nameLower.includes(term) ||
      aboutLower.includes(term) ||
      idLower.includes(stripped) ||
      (slugLower !== '' && slugLower.includes(slugTerm))
    )
  })
}

export interface ListBotsQueryNode extends BotParentageNode {
  name: string
  about?: string | null
  groupId?: string | null
}

export type ListBotsQueryMatch<T extends ListBotsQueryNode> = T & {
  depth: number
  botKind: BotKind
  parentBotName: string | null
  relationship: BotProfileRelationship
  section: string
  sectionId: string | null
  aboutPreview: string
  aboutTruncated: boolean
  slug: string | null
  mention: string | null
  handle: string
  nameHandle: string | null
  handles: string[]
  nameHandleShadowed: boolean
  nameHandleAmbiguous: boolean
  teamNameWarning?: string | null
}

export type QueryBotsForListResult<T extends ListBotsQueryNode> =
  | {
      ok: true
      callerIsSubBot: boolean
      callerParentBotId: string | null
      scope: ListBotsScope
      search?: string
      section?: string
      bots: Array<ListBotsQueryMatch<T>>
      teamNameCollisions?: TeamNameCollisionIssue[]
    }
  | { ok: false; code: 'not_found' | 'invalid_args'; reason: string }

function resolveBotRelationship(
  caller: BotParentageNode,
  target: BotParentageNode,
  bots: ReadonlyArray<BotParentageNode>,
): BotProfileRelationship {
  if (target.id === caller.id) return 'self'
  if (caller.parentBotId === null) {
    return areBotsInSameTeam(caller.id, target.id, bots) ? 'sub-bot' : 'peer'
  }
  if (target.id === caller.parentBotId) return 'leader'
  if (target.parentBotId === null) return 'peer'
  return 'team-member'
}

/**
 * Apply authorized scope resolution first, then resolve live effective section/parent metadata
 * and apply optional `section` and `search` filters (AND semantics) while preserving list order.
 * Handle metadata is always computed against the unfiltered scope universe (never the post-filter subset).
 */
export function queryBotsForList<T extends ListBotsQueryNode>(input: {
  callerBotId: string
  bots: ReadonlyArray<T>
  groups: ReadonlyArray<Pick<BotGroup, 'id' | 'name'>>
  scope: ListBotsScope
  search?: unknown
  section?: unknown
}): QueryBotsForListResult<T> {
  const filtersCheck = resolveListBotsFilters({ search: input.search, section: input.section })
  if (!filtersCheck.ok) {
    return { ok: false, code: 'invalid_args', reason: filtersCheck.reason }
  }
  const { filters } = filtersCheck

  const listed = listBotsByScope(input.callerBotId, input.bots, input.scope)
  if (!listed.ok) {
    return { ok: false, code: listed.code, reason: listed.reason }
  }

  const botsById = new Map<string, T>()
  for (const bot of input.bots) botsById.set(bot.id, bot)
  const caller = botsById.get(input.callerBotId)!
  const sectionNodesById = new Map<string, { id: string; parentBotId: string | null; groupId: string | null }>()
  for (const bot of input.bots) {
    sectionNodesById.set(bot.id, {
      id: bot.id,
      parentBotId: bot.parentBotId,
      groupId: bot.groupId ?? null,
    })
  }
  const groupsById = new Map<string, Pick<BotGroup, 'id' | 'name'>>()
  for (const group of input.groups) groupsById.set(group.id, group)
  const handleScope = listHandleScopeCandidates(input.callerBotId, input.bots, input.scope)
  const callerTeamId = resolveBotTeamId(caller.id, input.bots)
  const teamMembers = callerTeamId ? listTeamMembers(callerTeamId, input.bots) : []
  const teamCollisions = findTeamNameCollisions(teamMembers)
  const isTeamScoped = input.scope === 'team' || input.scope === 'children' || input.scope === 'descendants'

  const matches: Array<ListBotsQueryMatch<T>> = []
  for (const bot of listed.bots) {
    const resolvedSection = resolveEffectiveBotSection(
      { id: bot.id, parentBotId: bot.parentBotId, groupId: bot.groupId ?? null },
      sectionNodesById,
      groupsById,
    )
    if (filters.section && !matchesBotSectionFilter(resolvedSection, filters.section)) {
      continue
    }
    if (filters.searchTerms.length > 0 && !matchesBotSearchTerms(bot, filters.searchTerms)) {
      continue
    }
    const parentMeta = resolveBotParentMetadata(bot, botsById)
    const preview = formatBotAboutPreview(bot.about)
    const handleMeta = computeBotHandleMetadata(bot, handleScope.candidates, {
      extraShadowIds: handleScope.extraShadowIds,
    })
    const sameTeam = callerTeamId !== null && resolveBotTeamId(bot.id, input.bots) === callerTeamId
    const memberIssues = sameTeam ? (teamCollisions.issuesByBotId[bot.id] ?? []) : []
    const hasTeamIssue = memberIssues.length > 0
    const effectiveNameHandle = hasTeamIssue ? null : handleMeta.nameHandle
    const effectiveHandles = hasTeamIssue ? [handleMeta.handle] : handleMeta.handles
    const effectiveShadowed =
      handleMeta.nameHandleShadowed || memberIssues.some((i) => i.kind === 'collides_with_bot_id')
    const effectiveAmbiguous =
      handleMeta.nameHandleAmbiguous ||
      memberIssues.some((i) => i.kind === 'duplicate_name' || i.kind === 'duplicate_slug')
    const rawDerivedSlug = deriveBotNameSlug(bot.name)
    const effectiveSlug = isTeamScoped
      ? !hasTeamIssue && rawDerivedSlug && !isReservedTeamMemberSlug(rawDerivedSlug)
        ? rawDerivedSlug
        : null
      : effectiveNameHandle
        ? effectiveNameHandle.slice(1)
        : null
    const effectiveMention = effectiveSlug ? `@${effectiveSlug}` : null
    const teamNameWarning = hasTeamIssue ? memberIssues.map((i) => i.message).join(' ') : null
    matches.push({
      ...bot,
      botKind: parentMeta.botKind,
      parentBotName: parentMeta.parentBotName,
      relationship: resolveBotRelationship(caller, bot, input.bots),
      section: resolvedSection.section,
      sectionId: resolvedSection.sectionId,
      aboutPreview: preview.about,
      aboutTruncated: preview.aboutTruncated,
      slug: effectiveSlug,
      mention: effectiveMention,
      handle: handleMeta.handle,
      nameHandle: effectiveNameHandle,
      handles: effectiveHandles,
      nameHandleShadowed: effectiveShadowed,
      nameHandleAmbiguous: effectiveAmbiguous,
      ...(teamNameWarning ? { teamNameWarning } : {}),
    })
  }

  return {
    ok: true,
    callerIsSubBot: listed.callerIsSubBot,
    callerParentBotId: listed.callerParentBotId,
    scope: input.scope,
    ...(filters.search ? { search: filters.search } : {}),
    ...(filters.section ? { section: filters.section } : {}),
    bots: matches,
    ...(isTeamScoped && teamCollisions.hasCollisions ? { teamNameCollisions: teamCollisions.issues } : {}),
  }
}

export type BotProfileRelationship = 'self' | 'peer' | 'leader' | 'sub-bot' | 'team-member'

export type ResolvedBotForGet<T extends ListBotsQueryNode> = T & {
  depth: number
  botKind: BotKind
  parentBotName: string | null
  relationship: BotProfileRelationship
  section: string
  sectionId: string | null
  about: string
  slug: string | null
  mention: string | null
  handle: string
  nameHandle: string | null
  handles: string[]
  nameHandleShadowed: boolean
  nameHandleAmbiguous: boolean
  teamNameWarning?: string | null
}

export type QueryBotForGetResult<T extends ListBotsQueryNode> =
  | {
      ok: true
      bot: ResolvedBotForGet<T>
    }
  | {
      ok: false
      code: 'invalid_args' | 'not_found' | 'ambiguous_target'
      reason: string
      candidates?: BotTargetCandidate[]
      conflict?: TeamNameConflictDetails
    }

/**
 * Return true iff `targetBotId` is within `callerBotId`'s authorized visibility domain
 * (matching the asymmetric visibility matrix):
 * - Every bot sees itself and all top-level bots.
 * - Top-level caller: self, direct sub-bots, and other top-level peer bots (never foreign sub-bots).
 * - Team member caller: self, team leader, fellow same-team direct members, and all other top-level bots
 *   (never foreign sub-bots).
 */
export function isBotVisibleToCaller(
  callerBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
): boolean {
  if (!callerBotId || !targetBotId) return false
  return listVisibleBotsForCaller(callerBotId, bots).some((bot) => bot.id === targetBotId)
}

/**
 * Resolve one visible bot's public profile metadata (full untruncated `about`, live effective
 * section/parent metadata, `botKind`, `depth`, caller-relative `relationship`, and handle
 * metadata) using the shared `resolveBotTarget()` resolver strictly within `callerBotId`'s
 * visible domain.
 *
 * Nonexistent and invisible/unauthorized targets return the exact same `not_found` error
 * message so hidden bots cannot be probed for existence or metadata.
 */
export function queryBotForGet<T extends ListBotsQueryNode>(input: {
  callerBotId: string
  targetBotId: string
  bots: ReadonlyArray<T>
  groups: ReadonlyArray<Pick<BotGroup, 'id' | 'name'>>
}): QueryBotForGetResult<T> {
  const botsById = new Map<string, T>()
  for (const bot of input.bots) botsById.set(bot.id, bot)

  const caller = botsById.get(input.callerBotId)
  if (!caller) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Caller bot "${input.callerBotId}" does not exist.`,
    }
  }

  const resolved = resolveBotTarget({
    callerBotId: caller.id,
    ref: input.targetBotId,
    bots: input.bots,
    scope: 'visible',
  })
  if (!resolved.ok) {
    return {
      ok: false,
      code:
        resolved.code === 'invalid_args'
          ? 'invalid_args'
          : resolved.code === 'ambiguous_target'
            ? 'ambiguous_target'
            : 'not_found',
      reason: resolved.reason,
      ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
    }
  }
  const target = resolved.bot
  const relationship = resolveBotRelationship(caller, target, input.bots)

  const sectionNodesById = new Map<string, { id: string; parentBotId: string | null; groupId: string | null }>()
  for (const bot of input.bots) {
    sectionNodesById.set(bot.id, {
      id: bot.id,
      parentBotId: bot.parentBotId,
      groupId: bot.groupId ?? null,
    })
  }
  const groupsById = new Map<string, Pick<BotGroup, 'id' | 'name'>>()
  for (const group of input.groups) groupsById.set(group.id, group)

  const resolvedSection = resolveEffectiveBotSection(
    { id: target.id, parentBotId: target.parentBotId, groupId: target.groupId ?? null },
    sectionNodesById,
    groupsById,
  )
  const parentMeta = resolveBotParentMetadata(target, botsById)
  const handleScope = listHandleScopeCandidates(caller.id, input.bots, 'visible')
  const handleMeta = computeBotHandleMetadata(target, handleScope.candidates, {
    extraShadowIds: handleScope.extraShadowIds,
  })
  const callerTeamId = resolveBotTeamId(caller.id, input.bots)
  const targetTeamId = resolveBotTeamId(target.id, input.bots)
  const sameTeam = callerTeamId !== null && callerTeamId === targetTeamId
  let slug: string | null
  let mention: string | null
  let teamNameWarning: string | null = null
  if (sameTeam) {
    const teamCollisions = findTeamNameCollisions(listTeamMembers(callerTeamId, input.bots))
    const memberIssues = teamCollisions.issuesByBotId[target.id] ?? []
    const derived = deriveBotNameSlug(target.name)
    if (memberIssues.length > 0 || !derived || isReservedTeamMemberSlug(derived)) {
      slug = null
      mention = null
      if (memberIssues.length > 0) {
        teamNameWarning = memberIssues.map((i) => i.message).join(' ')
      }
    } else {
      slug = derived
      mention = `@${derived}`
    }
  } else {
    slug = handleMeta.nameHandle ? handleMeta.nameHandle.slice(1) : null
    mention = handleMeta.nameHandle
  }

  return {
    ok: true,
    bot: {
      ...target,
      depth: getBotDepth(target.id, input.bots),
      botKind: parentMeta.botKind,
      parentBotName: parentMeta.parentBotName,
      relationship,
      section: resolvedSection.section,
      sectionId: resolvedSection.sectionId,
      about: normalizeBotFullAbout(target.about),
      slug,
      mention,
      handle: handleMeta.handle,
      nameHandle: handleMeta.nameHandle,
      handles: handleMeta.handles,
      nameHandleShadowed: handleMeta.nameHandleShadowed,
      nameHandleAmbiguous: handleMeta.nameHandleAmbiguous,
      ...(teamNameWarning ? { teamNameWarning } : {}),
    },
  }
}

/** Resolve `list_bots` scope from `scope` (accepting deprecated `'channel'` alias for `'team'`) or deprecated `includeDescendants` alias. */
export function resolveListBotsScope(args: {
  scope?: unknown
  includeDescendants?: unknown
}): { ok: true; scope: ListBotsScope } | { ok: false; reason: string } {
  if (args.scope !== undefined && args.scope !== null && args.scope !== '') {
    if (args.scope === 'channel') {
      return { ok: true, scope: 'team' }
    }
    if (typeof args.scope === 'string' && (LIST_BOTS_SCOPES as readonly string[]).includes(args.scope)) {
      return { ok: true, scope: args.scope as ListBotsScope }
    }
    return {
      ok: false,
      reason: 'Invalid scope. Must be one of "team", "children", "descendants", "peers", or "all".',
    }
  }
  if (args.includeDescendants) {
    return { ok: true, scope: 'descendants' }
  }
  return { ok: true, scope: 'team' }
}

export type ListBotsByScopeResult<T extends BotParentageNode> =
  | {
      ok: true
      callerIsSubBot: boolean
      callerParentBotId: string | null
      bots: Array<T & { depth: number }>
    }
  | { ok: false; code: 'not_found'; reason: string }

/**
 * List bots visible to `callerBotId` for the given `list_bots` scope, preserving list order:
 * - `team`: other members of the caller's flat team.
 * - `children` / `descendants`: caller's own sub-bots (empty for sub-bots).
 * - `peers`: for team leaders, all other top-level bots; for team members, all top-level bots
 *   (team leader + external top-level peers, matching `message_bot` permitted targets).
 * - `all`: all other bots visible to the caller (same-team members + external top-level bots,
 *   deduplicated, zero foreign team members).
 */
export function listBotsByScope<T extends BotParentageNode>(
  callerBotId: string,
  bots: ReadonlyArray<T>,
  scope: ListBotsScope,
): ListBotsByScopeResult<T> {
  const caller = bots.find((bot) => bot.id === callerBotId)
  if (!caller) {
    return {
      ok: false,
      code: 'not_found',
      reason: `Caller bot "${callerBotId}" does not exist.`,
    }
  }
  const callerIsSubBot = caller.parentBotId !== null
  const callerTeamId = resolveBotTeamId(callerBotId, bots)
  const result: Array<T & { depth: number }> = []
  switch (scope) {
    case 'team':
      for (const bot of bots) {
        if (bot.id !== callerBotId && callerTeamId && resolveBotTeamId(bot.id, bots) === callerTeamId) {
          result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
        }
      }
      break
    case 'children':
      for (const bot of bots) {
        if (bot.parentBotId === callerBotId) {
          result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
        }
      }
      break
    case 'descendants':
      for (const bot of bots) {
        if (isDescendantBot(callerBotId, bot.id, bots)) {
          result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
        }
      }
      break
    case 'peers':
      // Top-level callers see all other top-level bots; sub-bot callers see all top-level bots
      // (both team leader and external top-level peers, matching message_bot targets).
      for (const bot of bots) {
        if (bot.id !== callerBotId && bot.parentBotId === null) {
          result.push({ ...bot, depth: 0 })
        }
      }
      break
    case 'all':
      for (const bot of listVisibleBotsForCaller(callerBotId, bots)) {
        if (bot.id !== callerBotId) {
          result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
        }
      }
      break
  }
  return { ok: true, callerIsSubBot, callerParentBotId: caller.parentBotId, bots: result }
}

/** List direct children (default) or all strict descendants of `ancestorId`, preserving list order. */
export function listDescendantBots<T extends BotParentageNode>(
  ancestorId: string,
  bots: ReadonlyArray<T>,
  options?: { includeDescendants?: boolean },
): Array<T & { depth: number }> {
  const includeDescendants = Boolean(options?.includeDescendants)
  const result: Array<T & { depth: number }> = []
  for (const bot of bots) {
    if (includeDescendants) {
      if (isDescendantBot(ancestorId, bot.id, bots)) {
        result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
      }
    } else if (bot.parentBotId === ancestorId) {
      result.push({ ...bot, depth: getBotDepth(bot.id, bots) })
    }
  }
  return result
}

/**
 * Enforce flat team membership for `create_bot`:
 * only top-level bots (`parentBotId === null`) may create direct sub-bots;
 * sub-bots MUST NOT create child sub-bots.
 */
export function canCreateSubBot(
  callerBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
  maxDepth: number = DEFAULT_BOT_MAX_SUB_BOT_DEPTH,
): BotCreationCheckResult {
  const byId = buildNodeMap(bots)
  const caller = byId.get(callerBotId)
  const callerDepth = getBotDepth(callerBotId, bots)
  if (!caller || callerDepth < 0) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Cannot create sub-bot: caller bot "${callerBotId}" does not exist.`,
    }
  }
  if (caller.parentBotId !== null || callerDepth > 0) {
    return {
      allowed: false,
      code: 'depth_cap',
      reason:
        'Cannot create sub-bot: team members cannot create child sub-bots. Teams are flat: only the top-level team leader may create team members.',
    }
  }
  const normalizedMax = Math.max(0, Math.min(1, Math.floor(maxDepth)))
  const nextDepth = callerDepth + 1
  if (nextDepth > normalizedMax) {
    return {
      allowed: false,
      code: 'depth_cap',
      reason: `Cannot create sub-bot: maximum sub-bot creation depth of ${normalizedMax} level reached.`,
    }
  }
  return { allowed: true, callerDepth, nextDepth }
}

/**
 * Enforce flat team management & status permissions:
 * - `'stop'` is leader-only (top-level team leader stopping its own direct team member).
 * - `'inspect'` (`bot_status`) is allowed for any member inspecting another member of the same team.
 */
export function canBotManageDescendant(
  callerBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
  action: 'stop' | 'inspect',
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  const caller = byId.get(callerBotId)
  if (!caller) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Caller bot "${callerBotId}" does not exist.`,
    }
  }
  const target = byId.get(targetBotId)
  if (!target) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Target bot "${targetBotId}" does not exist.`,
    }
  }
  if (targetBotId === callerBotId) {
    return {
      allowed: false,
      code: 'access_denied',
      reason:
        action === 'stop'
          ? `Cannot stop self ("${targetBotId}"). Only direct team members may be stopped by the team leader.`
          : `Cannot inspect self ("${targetBotId}"). Specify another team member’s botId.`,
    }
  }
  if (action === 'inspect') {
    if (!areBotsInSameTeam(callerBotId, targetBotId, bots)) {
      return {
        allowed: false,
        code: 'access_denied',
        reason: `Access denied: cannot inspect "${target.name || targetBotId}" (${targetBotId}) because it is not a member of this team.`,
      }
    }
    return { allowed: true }
  }
  // action === 'stop' is team-leader-only.
  if (caller.parentBotId !== null) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: team members cannot stop other bots. Only the team leader may stop team members.`,
    }
  }
  if (!isDescendantBot(callerBotId, targetBotId, bots)) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: cannot stop "${target.name || targetBotId}" (${targetBotId}) because it is not a member of this team.`,
    }
  }
  return { allowed: true }
}

/**
 * Enforce direct bot-to-bot messaging permissions for `message_bot`:
 * - Team leaders (top-level bots) may send direct messages to their own direct team members or other top-level peer bots
 *   (cannot initiate direct messages to another team's members).
 * - Team members (sub-bots) may send direct messages to their team leader OR any other top-level peer bot
 *   (rejects sibling team members with a post_team_message hint and foreign team members).
 */
export function canBotMessagePeer(
  senderBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  const sender = byId.get(senderBotId)
  if (!sender) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Sender bot "${senderBotId}" does not exist.`,
    }
  }
  const target = byId.get(targetBotId)
  if (!target) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Target bot "${targetBotId}" does not exist.`,
    }
  }
  if (senderBotId === targetBotId) {
    return { allowed: true }
  }
  if (sender.parentBotId !== null) {
    if (target.parentBotId === null) {
      return { allowed: true }
    }
    if (areBotsInSameTeam(senderBotId, targetBotId, bots)) {
      return {
        allowed: false,
        code: 'access_denied',
        reason: `Access denied: team member "${sender.name || senderBotId}" can only send direct messages via message_bot to its team leader (${sender.parentBotId}) or top-level peer bots, not sibling team member "${target.name || targetBotId}" (${targetBotId}). Use post_team_message for team communication.`,
      }
    }
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: team member "${sender.name || senderBotId}" can only send direct messages via message_bot to its team leader (${sender.parentBotId}) or top-level peer bots, not "${target.name || targetBotId}" (${targetBotId}).`,
    }
  }
  if (target.parentBotId !== null && target.parentBotId !== senderBotId) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: cannot message team member "${target.name || targetBotId}" (${targetBotId}) via message_bot because it belongs to another bot’s team.`,
    }
  }
  return { allowed: true }
}

/** Alias for direct bot-to-bot permission enforcement (`message_bot`). */
export const canBotDirectMessageTarget = canBotMessagePeer

/**
 * Enforce direct reply permissions for `respond_to_message`:
 * - Always allows whenever `canBotMessagePeer` allows.
 * - Explicitly allows a top-level bot to reply back to an active inbound direct message
 *   (`directKind: 'request'` or `'reply'`) sent by an existing foreign team member, without
 *   granting unsolicited `message_bot` or discovery access to that foreign team member.
 * - Continues to deny invalid sub-bot-to-sub-bot direct replies.
 */
export function canBotRespondToDirectSender(
  responderBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
  options?: { activeInboundDirect?: boolean },
): BotAccessCheckResult {
  const direct = canBotMessagePeer(responderBotId, targetBotId, bots)
  if (direct.allowed) return direct
  if (options?.activeInboundDirect) {
    const byId = buildNodeMap(bots)
    const responder = byId.get(responderBotId)
    const target = byId.get(targetBotId)
    if (responder && target && responder.parentBotId === null && target.parentBotId !== null) {
      return { allowed: true }
    }
  }
  return direct
}

/**
 * Enforce strictly same-team permissions for `post_team_message`:
 * - Any team member (leader or direct member) may message another member of the same flat team.
 * - External top-level peers are rejected with a `Use message_bot` routing hint for both leaders and members.
 * - Foreign team members are rejected without leaking existence across teams.
 */
export function canBotPostToTeamTarget(
  senderBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  const sender = byId.get(senderBotId)
  if (!sender) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Sender bot "${senderBotId}" does not exist.`,
    }
  }
  const target = byId.get(targetBotId)
  if (!target) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Target bot "${targetBotId}" does not exist.`,
    }
  }
  if (senderBotId === targetBotId) {
    return { allowed: true }
  }
  if (areBotsInSameTeam(senderBotId, targetBotId, bots)) {
    return { allowed: true }
  }
  if (target.parentBotId === null) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: "${target.name || targetBotId}" (${targetBotId}) is not a member of this team. Use message_bot to message another top-level peer bot.`,
    }
  }
  if (sender.parentBotId !== null) {
    return {
      allowed: false,
      code: 'access_denied',
      reason: `Access denied: team member "${sender.name || senderBotId}" can only message members of its own team via post_team_message, not "${target.name || targetBotId}" (${targetBotId}).`,
    }
  }
  return {
    allowed: false,
    code: 'access_denied',
    reason: `Access denied: cannot message team member "${target.name || targetBotId}" (${targetBotId}) because it belongs to another team.`,
  }
}

/**
 * Enforce overall bot-to-bot reachability:
 * - All members of the same team (leader + direct members) can communicate via `post_team_message`.
 * - Both team leaders and team members may initiate direct `message_bot` exchanges with external top-level peer bots.
 * - Neither team leaders nor team members may initiate messages to another team's members.
 */
export function canBotMessageTarget(
  senderBotId: string,
  targetBotId: string,
  bots: ReadonlyArray<BotParentageNode>,
): BotAccessCheckResult {
  const byId = buildNodeMap(bots)
  const sender = byId.get(senderBotId)
  if (!sender) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Sender bot "${senderBotId}" does not exist.`,
    }
  }
  const target = byId.get(targetBotId)
  if (!target) {
    return {
      allowed: false,
      code: 'not_found',
      reason: `Target bot "${targetBotId}" does not exist.`,
    }
  }
  if (senderBotId === targetBotId) {
    return { allowed: true }
  }
  // Same flat team: leader and all direct members can message each other symmetrically.
  if (areBotsInSameTeam(senderBotId, targetBotId, bots)) {
    return { allowed: true }
  }
  // Cross-team: external top-level peer bots are reachable via message_bot from both leaders and members.
  if (target.parentBotId === null) {
    return { allowed: true }
  }
  // Cross-team: foreign team members are never directly reachable.
  return {
    allowed: false,
    code: 'access_denied',
    reason: `Access denied: cannot message team member "${target.name || targetBotId}" (${targetBotId}) because it belongs to another team.`,
  }
}

/**
 * Format a durable team leader inbox wake prompt when one or more team members settle turns on the team.
 * Carries team/event sequence metadata and instructs the team leader to call `read_team`
 * without duplicating private assistant text outside the team activity stream.
 */
export function formatTeamSettleWakeText(input: {
  teamId: string
  teamSeq: number
  childId: string
  childName: string
  status: 'completed' | 'error'
  responseOutcome?: 'replied' | 'no_response' | 'no_reply' | 'error' | 'aborted' | null
  responseTeamSeq?: number | null
  coalesced?: ReadonlyArray<{
    teamSeq: number
    childId: string
    childName: string
    status: 'completed' | 'error'
    responseOutcome?: 'replied' | 'no_response' | 'no_reply' | 'error' | 'aborted' | null
    responseTeamSeq?: number | null
  }>
}): string {
  const describeOutcome = (item: {
    status: 'completed' | 'error'
    responseOutcome?: 'replied' | 'no_response' | 'no_reply' | 'error' | 'aborted' | null
    responseTeamSeq?: number | null
  }): string => {
    if (item.status === 'error' || item.responseOutcome === 'error') return 'ended with an error'
    if (item.responseOutcome === 'no_reply') return 'ended without required team response'
    if (item.responseOutcome === 'no_response') return 'closed its team turn with noResponse'
    if (item.responseOutcome === 'replied' && typeof item.responseTeamSeq === 'number') {
      return `responded in team message #${item.responseTeamSeq}`
    }
    return 'finished its turn'
  }

  if (input.coalesced && input.coalesced.length > 1) {
    const items = input.coalesced
      .map((item) => `- seq #${item.teamSeq}: team member "${item.childName}" (${item.childId}) ${describeOutcome(item)}`)
      .join('\n')
    return `Team updates (team ${input.teamId}, latest seq #${input.teamSeq}, ${input.coalesced.length} team member turns settled):\n${items}\nCall read_team to inspect the bot.turn.settled lifecycle events and catch up on team activity (informational only; no respond_to_team_message required).`
  }

  const outcome = describeOutcome(input)
  return `Team update (team ${input.teamId}, seq #${input.teamSeq}): team member "${input.childName}" (${input.childId}) ${outcome}. Call read_team to read the bot.turn.settled event and catch up on team activity (informational only; no respond_to_team_message required).`
}

/** Format a bounded summary notification sent to a parent bot when a child finishes a run. */
export function formatSubBotSettleSummary(input: {
  childId: string
  childName: string
  replyText?: string
  errorText?: string
  maxChars?: number
}): string {
  const maxChars = Math.max(120, Math.floor(input.maxChars ?? 1_500))
  const rawReply = input.replyText?.trim() ?? ''
  const rawError = input.errorText?.trim() ?? ''
  let body = rawReply || (rawError ? `Run ended with error: ${rawError}` : 'Completed with no text response.')
  if (body.length > maxChars) {
    body = `${body.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
  }
  return `Sub-bot "${input.childName}" (${input.childId}) finished its run.\n\nSummary:\n${body}`
}

/** Parse an optional `model` argument passed to `create_bot`. */
export function parseCreateBotModelArg(raw: unknown): { ok: true; model: AiModelRef | null } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, model: null }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { ok: true, model: null }
    const dblIdx = trimmed.indexOf('::')
    if (dblIdx > 0 && dblIdx < trimmed.length - 2) {
      return {
        ok: true,
        model: {
          provider: trimmed.slice(0, dblIdx).trim(),
          id: trimmed.slice(dblIdx + 2).trim(),
        },
      }
    }
    const slashIdx = trimmed.indexOf('/')
    if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
      return {
        ok: true,
        model: {
          provider: trimmed.slice(0, slashIdx).trim(),
          id: trimmed.slice(slashIdx + 1).trim(),
        },
      }
    }
    return {
      ok: true,
      model: { provider: '', id: trimmed },
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as { provider?: unknown; id?: unknown }
    const provider = typeof obj.provider === 'string' ? obj.provider.trim() : ''
    const id = typeof obj.id === 'string' ? obj.id.trim() : ''
    if (!provider || !id) {
      return {
        ok: false,
        reason: 'When passing model as an object, provide both non-empty "provider" and "id" strings.',
      }
    }
    return { ok: true, model: { provider, id } }
  }
  return {
    ok: false,
    reason: 'Model must be a string (e.g. "provider/modelId" or "modelId") or an object with { provider, id }.',
  }
}

export interface TeamNameConflictDetails {
  code: TeamMemberNameValidationErrorCode
  slug: string | null
  conflictingBotId?: string
  conflictingBotName?: string
  conflictingBotSlug?: string | null
}

export interface SubBotStatusSnapshot {
  id: string
  name: string
  slug?: string | null
  mention?: string | null
  handle?: string
  nameHandle?: string | null
  handles?: string[]
  nameHandleShadowed?: boolean
  nameHandleAmbiguous?: boolean
  teamNameWarning?: string | null
  botKind: BotKind
  parentBotId: string | null
  parentBotName: string | null
  relationship?: BotProfileRelationship
  depth: number
  section: string
  sectionId: string | null
  about: string
  aboutTruncated: boolean
  backend?: BotBackendKind
  cliHarnessId?: BotCliHarnessId | null
  cliModel?: string | null
  cliReasoningEffort?: string | null
  state: 'running' | 'idle'
  disabled?: boolean
  busy: boolean
  compacting: boolean
  waitingApproval: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  unread: number
  queuedCount: number
  model: AiModelRef | null
}

export type ListBotTemplatesForToolResult =
  | {
      ok: true
      templates: BotAssignedBotTemplateSummary[]
    }
  | {
      ok: false
      code: 'not_found' | 'degraded' | 'error'
      reason: string
    }

export type CreateSubBotResult =
  | {
      ok: true
      bot: {
        id: string
        name: string
        parentBotId: string
        depth: number
        homeDir: string
        backend?: BotBackendKind
        cliHarnessId?: BotCliHarnessId | null
        cliModel?: string | null
        cliReasoningEffort?: string | null
        model: AiModelRef | null
        templateProvenance?: BotTemplateProvenance | null
      }
    }
  | {
      ok: false
      code:
        | 'invalid_input'
        | 'invalid_args'
        | 'not_found'
        | 'depth_cap'
        | 'no_templates_assigned'
        | 'template_not_found'
        | 'template_ambiguous'
        | 'preflight_failed'
        | 'degraded'
        | 'aborted'
        | 'error'
      reason: string
      candidates?: Array<{ id: string; name: string }>
      conflict?: TeamNameConflictDetails
    }

export interface BotProfileSnapshot {
  id: string
  name: string
  slug?: string | null
  mention?: string | null
  handle?: string
  nameHandle?: string | null
  handles?: string[]
  nameHandleShadowed?: boolean
  nameHandleAmbiguous?: boolean
  teamNameWarning?: string | null
  about: string
  botKind: BotKind
  parentBotId: string | null
  parentBotName: string | null
  depth: number
  relationship: BotProfileRelationship
  section: string
  sectionId: string | null
  backend?: BotBackendKind
  cliHarnessId?: BotCliHarnessId | null
  cliModel?: string | null
  cliReasoningEffort?: string | null
  state: 'running' | 'idle'
  disabled?: boolean
  busy: boolean
  compacting: boolean
  waitingApproval: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  unread: number
  queuedCount: number
  model: AiModelRef | null
}

export type GetBotResult =
  | { ok: true; bot: BotProfileSnapshot }
  | {
      ok: false
      code: 'invalid_args' | 'not_found' | 'ambiguous_target'
      reason: string
      candidates?: BotTargetCandidate[]
      conflict?: TeamNameConflictDetails
    }

export type GetSubBotStatusResult =
  | { ok: true; status: SubBotStatusSnapshot }
  | {
      ok: false
      code: 'invalid_args' | 'not_found' | 'access_denied' | 'ambiguous_target'
      reason: string
      candidates?: BotTargetCandidate[]
      conflict?: TeamNameConflictDetails
    }

export type ListSubBotsResult =
  | {
      ok: true
      bots: SubBotStatusSnapshot[]
      callerIsSubBot?: boolean
      callerParentBotId?: string | null
      scope?: ListBotsScope
      search?: string
      section?: string
      teamNameCollisions?: TeamNameCollisionIssue[]
    }
  | { ok: false; code: 'not_found' | 'invalid_args'; reason: string }

export type StopSubBotResult =
  | { ok: true; botId: string; botName: string; wasRunning: boolean }
  | {
      ok: false
      code: 'invalid_args' | 'not_found' | 'access_denied' | 'ambiguous_target'
      reason: string
      candidates?: BotTargetCandidate[]
      conflict?: TeamNameConflictDetails
    }

export interface UpdateBotFromToolPatch {
  name?: string
  about?: string
  instructions?: string | null
  avatarEmoji?: string
  avatarColor?: BotAvatarColorId
  avatarKind?: BotAvatarKind
  avatarImagePath?: string
  removeAvatarImage?: boolean
  model?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | null
  cliModel?: string | null
  cliReasoningEffort?: string | null
  mcpServers?: string[]
}

export interface UpdateBotFromToolInput {
  callerBotId: string
  callerHomeDir?: string
  targetBotId?: string
  patch: UpdateBotFromToolPatch
  signal?: AbortSignal
}

export type UpdateBotFromToolResult =
  | {
      ok: true
      isSelf: boolean
      changedFields: string[]
      renamedFrom?: string
      bot: {
        id: string
        name: string
        about: string
        instructions?: string | null
        parentBotId: string | null
        backend: BotBackendKind
        cliHarnessId: BotCliHarnessId | null
        cliModel: string | null
        cliReasoningEffort: string | null
        model: AiModelRef | null
        reasoningEffort: AiReasoningEffort | null
        mcpServers: string[]
        avatarKind: BotAvatarKind
        avatarColor: BotAvatarColorId
        avatarEmoji: string
        avatarImageVersion: string | null
      }
    }
  | {
      ok: false
      code: 'invalid_args' | 'not_found' | 'access_denied' | 'ambiguous_target' | 'aborted' | 'error'
      reason: string
      candidates?: BotTargetCandidate[]
      conflict?: TeamNameConflictDetails
    }

export interface CreateSubBotToolsOptions {
  maxDepth?: number
  listBotTemplates?: (input: { callerBotId: string }) => Promise<ListBotTemplatesForToolResult>
  createSubBot: (input: {
    callerBotId: string
    template: string
    name: string
    about: string
    signal?: AbortSignal
  }) => Promise<CreateSubBotResult>
  updateBot?: (input: UpdateBotFromToolInput) => Promise<UpdateBotFromToolResult>
  getBot?: (input: { callerBotId: string; targetBotId: string }) => Promise<GetBotResult>
  getBotStatus: (input: { callerBotId: string; targetBotId: string }) => Promise<GetSubBotStatusResult>
  listBots: (input: {
    callerBotId: string
    scope: ListBotsScope
    search?: string
    section?: string
  }) => Promise<ListSubBotsResult>
  stopSubBot: (input: { callerBotId: string; targetBotId: string }) => Promise<StopSubBotResult>
}

const UPDATE_BOT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'botId',
  'name',
  'about',
  'instructions',
  'avatarEmoji',
  'avatarColor',
  'avatarKind',
  'avatarImagePath',
  'removeAvatarImage',
  'model',
  'reasoningEffort',
  'cliModel',
  'cliReasoningEffort',
  'mcpServers',
])

const CREATE_BOT_ALLOWED_KEYS: ReadonlySet<string> = new Set(['template', 'name', 'about'])

const UPDATE_BOT_IMMUTABLE_BACKEND_KEYS: ReadonlySet<string> = new Set([
  'backend',
  'harnessId',
  'cliHarnessId',
])

const UPDATE_BOT_TOP_LEVEL_ONLY_KEYS: ReadonlySet<string> = new Set([
  'pinned',
  'groupId',
  'section',
  'sectionId',
  'position',
  'order',
])

function formatModelLabel(model: AiModelRef | null): string {
  return model ? `${model.provider}/${model.id}` : 'app default'
}

/** Build the seven `agent-management` sub-bot, template discovery, and monitoring tools. */
export function createSubBotTools(options: CreateSubBotToolsOptions): BotTool[] {

  const listBotTemplatesTool: BotTool = {
    name: 'list_bot_templates',
    label: 'List bot templates',
    category: 'agent-management',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'List Bot Templates currently assigned to this bot for creating direct sub-bots via create_bot',
    description:
      'List the profile-scoped Bot Templates currently effectively assigned to this bot (read-only). Use this before calling create_bot to inspect available template IDs, names, selection guidance (about), backend/model/effort, and capability counts, then pass the chosen template ID (preferred) or unique name as `template` in create_bot. Only top-level bots may call create_bot; templates are creation presets and never lock post-creation configuration.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    summarize() {
      return 'assigned'
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      if (args !== undefined && args !== null) {
        if (typeof args !== 'object' || Array.isArray(args)) {
          return {
            text: 'Invalid arguments: list_bot_templates takes no parameters.',
            details: { code: 'invalid_input' },
            isError: true,
          }
        }
        const extraKeys = Object.keys(args as Record<string, unknown>)
        if (extraKeys.length > 0) {
          return {
            text: `Unknown parameter "${extraKeys[0]}" in list_bot_templates arguments. This tool takes no parameters.`,
            details: { code: 'invalid_input', field: extraKeys[0] },
            isError: true,
          }
        }
      }
      if (!options.listBotTemplates) {
        return {
          text: 'No Bot Templates are assigned to this bot. Ask the owner to create a template in Preferences › Bot Templates and assign it in Edit bot (or enable "Assign to all bots").',
          details: { count: 0, templates: [] },
        }
      }
      const res = await options.listBotTemplates({ callerBotId: ctx.botId })
      if (!res.ok) {
        return {
          text: res.reason,
          details: { code: res.code, reason: res.reason },
          isError: true,
        }
      }
      if (res.templates.length === 0) {
        return {
          text: 'No Bot Templates are currently assigned to this bot. Ask the owner to create a template in Preferences › Bot Templates and assign it in Edit bot (or enable "Assign to all bots").',
          details: { count: 0, templates: [] },
        }
      }
      const lines = res.templates.map((t) => {
        const modelDesc =
          t.backend === 'cli-agent'
            ? `cli-agent/${t.cliHarnessId ?? 'antigravity'} (${t.cliModel ?? 'default'}${t.cliReasoningEffort ? `, effort: ${t.cliReasoningEffort}` : ''})`
            : `pi (${t.model ? `${t.model.provider}/${t.model.id}` : 'default'}${t.reasoningEffort ? `, effort: ${t.reasoningEffort}` : ''})`
        const caps: string[] = []
        if (t.hasInstructions) caps.push('instructions')
        if (t.ruleCount > 0) caps.push(`${t.ruleCount} ${t.ruleCount === 1 ? 'rule' : 'rules'}`)
        if (t.localSkillCount > 0) caps.push(`${t.localSkillCount} local ${t.localSkillCount === 1 ? 'skill' : 'skills'}`)
        if (t.librarySkillCount > 0) caps.push(`${t.librarySkillCount} library ${t.librarySkillCount === 1 ? 'skill' : 'skills'}`)
        if (t.routineCount > 0) caps.push(`${t.routineCount} ${t.routineCount === 1 ? 'routine' : 'routines'}`)
        if (t.mcpServerCount > 0) caps.push(`${t.mcpServerCount} MCP`)
        const capsSuffix = caps.length > 0 ? ` [${caps.join(', ')}]` : ''
        const aboutInline = sanitizeInlineListText(t.about)
        const aboutSuffix = aboutInline ? ` — ${aboutInline}` : ''
        return `- ${t.name} (id: ${t.id}) · ${modelDesc}${capsSuffix}${aboutSuffix}`
      })
      return {
        text: `Assigned Bot Templates (${res.templates.length}):\n${lines.join('\n')}`,
        details: { count: res.templates.length, templates: res.templates },
      }
    },
  }

  const createBotTool: BotTool = {
    name: 'create_bot',
    label: 'Create sub-bot',
    category: 'agent-management',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Create a direct team member (sub-bot) from an assigned Bot Template (call list_bot_templates first; team-leader-only)',
    description:
      'Create a new direct team member (sub-bot) in this top-level team leader’s flat team from one of this bot’s currently assigned Bot Templates. Call `list_bot_templates` first, then pass the chosen template ID (preferred) or unique name as `template`, along with the team member’s instance-specific `name` and task-specific `about`. Raw backend, model, harness, effort, MCP, instructions, skills, rules, or routines overrides are prohibited and rejected. Teams are flat (team leader + direct team members only): only top-level team leaders may call create_bot; team members (sub-bots) are rejected server-side. Once created, the team member’s configuration is ordinary bot state editable via normal ownership paths.',
    parameters: {
      type: 'object',
      properties: {
        template: {
          type: 'string',
          description: 'Required Bot Template selector: exact template ID (preferred) or unique assigned template name from list_bot_templates.',
        },
        name: {
          type: 'string',
          description:
            'Display name for the new child bot (1–80 characters; must include an ASCII letter/digit for its unique team @<slug>, must not use reserved "@all", and must be unique in this team).',
        },
        about: {
          type: 'string',
          description: 'Task-specific About description of the new child bot’s role and expertise (Markdown).',
        },
      },
      required: ['template', 'name', 'about'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('create_bot', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { created: false, aborted: true }, isError: true }
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return {
          text: 'Invalid arguments: create_bot requires { template, name, about }.',
          details: { created: false, code: 'invalid_input' },
          isError: true,
        }
      }
      const params = args as Record<string, unknown>
      for (const key of Object.keys(params)) {
        if (key === 'adminAccess' || key === 'admin_access') {
          return {
            text: `Parameter "${key}" is owner-only and cannot be set via create_bot. Only the human user can grant or revoke Admin access in the Edit bot dialog.`,
            details: { created: false, code: 'invalid_input', field: key },
            isError: true,
          }
        }
        if (BOT_CREATE_FORBIDDEN_OVERRIDE_KEYS.has(key)) {
          return {
            text: `Parameter "${key}" is not allowed on create_bot. Direct raw backend, model, effort, MCP, instructions, skill, rule, routine, template-assignment, and provenance overrides are rejected. Call list_bot_templates and pass only { template, name, about }.`,
            details: { created: false, code: 'invalid_input', field: key },
            isError: true,
          }
        }
        if (!CREATE_BOT_ALLOWED_KEYS.has(key)) {
          return {
            text: `Unknown parameter "${key}" in create_bot arguments. Only { template, name, about } are accepted.`,
            details: { created: false, code: 'invalid_input', field: key },
            isError: true,
          }
        }
      }

      const template = typeof params.template === 'string' ? params.template.trim() : ''
      if (!template) {
        return {
          text: 'A non-empty "template" selector (template ID or unique assigned template name) is required. Call list_bot_templates to see your assigned templates.',
          details: { created: false, code: 'invalid_input', field: 'template' },
          isError: true,
        }
      }
      const name = typeof params.name === 'string' ? params.name.trim() : ''
      const nameErr = botNameLengthError(name)
      if (nameErr) {
        return { text: nameErr, details: { created: false, code: 'invalid_input', field: 'name' }, isError: true }
      }
      if (typeof params.about !== 'string') {
        return {
          text: 'Invalid "about" argument: expected a string describing the new sub-bot’s role.',
          details: { created: false, code: 'invalid_input', field: 'about' },
          isError: true,
        }
      }
      if (params.about.includes('\0')) {
        return {
          text: 'Invalid "about" argument: must not contain NUL bytes.',
          details: { created: false, code: 'invalid_input', field: 'about' },
          isError: true,
        }
      }
      const about = params.about

      const result = await options.createSubBot({
        callerBotId: ctx.botId,
        template,
        name,
        about,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      if (!result.ok) {
        return {
          text: redact(result.reason),
          details: {
            created: false,
            ...(result.code === 'aborted' ? { aborted: true } : {}),
            code: result.code,
            reason: redact(result.reason),
            ...(result.candidates ? { candidates: result.candidates } : {}),
            ...(result.conflict ? { conflict: result.conflict } : {}),
          },
          isError: true,
        }
      }

      const backendNote =
        result.bot.backend === 'cli-agent'
          ? `, backend: cli-agent (${result.bot.cliHarnessId}${result.bot.cliModel ? `, model: ${result.bot.cliModel}` : ''}${result.bot.cliReasoningEffort ? `, effort: ${result.bot.cliReasoningEffort}` : ''})`
          : result.bot.model
            ? `, backend: pi (${result.bot.model.provider}/${result.bot.model.id})`
            : ''
      const templateNote = result.bot.templateProvenance
        ? `, template: "${result.bot.templateProvenance.templateName}" (${result.bot.templateProvenance.templateId}, rev ${result.bot.templateProvenance.templateRevision})`
        : ''

      return {
        text: `Created child sub-bot "${result.bot.name}" (id: ${result.bot.id}, parent: ${result.bot.parentBotId}, depth: ${result.bot.depth}${templateNote}${backendNote}).`,
        activityDetail: `${result.bot.name} (${result.bot.id})`,
        details: { created: true, bot: result.bot },
      }
    },
  }

  const botStatusTool: BotTool = {
    name: 'bot_status',
    label: 'Bot status',
    category: 'agent-management',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Check a same-team member’s state (running/idle, last message, unread)',
    description:
      'Inspect the current state of another member in this bot’s team (the team leader or a direct team member): whether it is running or idle, its team-scoped handles, last message preview and timestamp, unread count, queued messages, role, and model. Accepts `@<id>` (stable), `@<name-slug>` (dynamic from current display name, resolved strictly against other team members), or a bare ID/slug. Scoped strictly to members of the caller’s team (use get_bot for full public profile/about/section details on any visible bot including self and external top-level peers).',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'The team member to inspect: `@<id>` (stable), `@<name-slug>` (dynamic), or a bare bot ID/slug.',
        },
      },
      required: ['botId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return typeof params.botId === 'string' ? params.botId.trim() : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const targetBotId = typeof params.botId === 'string' ? params.botId.trim() : ''
      if (!targetBotId) {
        return {
          text: 'Provide a non-empty target botId or @handle.',
          details: { code: 'invalid_args' },
          isError: true,
        }
      }
      const result = await options.getBotStatus({ callerBotId: ctx.botId, targetBotId })
      if (!result.ok) {
        return {
          text: result.reason,
          details: {
            code: result.code,
            reason: result.reason,
            ...(result.candidates ? { candidates: result.candidates } : {}),
          },
          isError: true,
        }
      }
      const s = result.status
      const roleLabel = s.parentBotId === null ? 'Team leader' : 'Team member'
      const handleMeta: Pick<BotHandleMetadata, 'handle' | 'nameHandle'> | undefined =
        s.handle !== undefined ? { handle: s.handle, nameHandle: s.nameHandle ?? null } : undefined
      const handleDisplay = formatBotHandleDisplay({ id: s.id, name: s.name }, handleMeta)
      const handleNote = s.teamNameWarning
        ? ` (WARNING: ${s.teamNameWarning})`
        : s.nameHandleShadowed
          ? ` (name handle shadowed by another bot’s ID; use ${s.handle ?? `@${s.id}`})`
          : s.nameHandleAmbiguous
            ? ` (name handle ambiguous; use ${s.handle ?? `@${s.id}`})`
            : ''
      const mentionDisplay = s.mention ?? (s.slug ? `@${s.slug}` : null)
      const lines = [
        `${roleLabel} "${s.name}" (${handleDisplay})`,
        `- ID: ${s.id}`,
        ...(s.slug ? [`- Slug: ${s.slug}`] : []),
        `- Team mention: ${mentionDisplay ?? 'unavailable (rename required)'}`,
        `- Handles: ${handleDisplay}${handleNote}`,
        ...(s.teamNameWarning ? [`- Warning: ${s.teamNameWarning}`] : []),
        `- State: ${s.state}${s.disabled ? ' (disabled)' : ''}${s.compacting ? ' (compacting)' : ''}${s.waitingApproval ? ' (waiting for approval)' : ''}`,
        `- Disabled: ${s.disabled ? 'yes' : 'no'}`,
        `- Parent: ${s.parentBotId ?? 'none'} (depth ${s.depth})`,
        `- Unread: ${s.unread}`,
        `- Queued: ${s.queuedCount}`,
        `- Model: ${formatModelLabel(s.model)}`,
        `- Last message: ${s.lastMessage ? `${s.lastMessage}${s.lastMessageAt ? ` (${new Date(s.lastMessageAt).toISOString()})` : ''}` : 'none'}`,
      ]
      return {
        text: lines.join('\n'),
        details: { status: s },
      }
    },
  }

  const listBotsTool: BotTool = {
    name: 'list_bots',
    label: 'List bots',
    category: 'agent-management',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet:
      'List or search team members or peer bots by scope, search terms, or section with @handles, status, section, kind/parent, and bounded about preview',
    description:
      'List or discover bots visible to this caller by scope, optional search terms, and optional section filter. Scopes: "team" (default: other members of this flat team — direct team members for the team leader, or team leader + fellow team members for a team member; address them in team chat via post_team_message using `@<slug>` only, or message_bot directly between team leader and direct team members), "children" / "descendants" (direct team members of a top-level team leader; empty for team members), "peers" (other top-level bots for team leaders; team leader and all top-level peer bots for team members — matching message_bot permitted top-level targets), or "all" (all other visible bots: same-team members plus external top-level peers; foreign team members are never visible). Filters compose with scope using AND semantics within authorized visibility (never broadening access): "search" matches all whitespace-separated terms case-insensitively across bot name, full stored about, bot ID, and `@<name-slug>`/`@<id>` handles; "section" matches effective section name (custom section name such as "Support", or "Ungrouped", inherited from the team leader for sub-bots; pinned bots retain their assigned section) or custom section ID case-insensitively. Returns unprefixed `id`, `slug` (derived non-empty unique slug, or null if legacy/collided/unsluggable), `mention` (`@<slug>` for team chat addressing), `handle` (`@<id>`, stable and rename-proof), `nameHandle` (`@<name-slug>` when unambiguous and unshadowed within the requested operation scope, else null), `handles` (unambiguous resolvable handles for that scope), plus `teamNameCollisions` warnings if any legacy duplicate/unsluggable team members exist, name, role, botKind ("top-level" or "sub-bot"), parentBotId, live-resolved parentBotName, section, sectionId, bounded about preview (max 500 chars) with aboutTruncated, running/idle state, waiting-approval tag, unread count, and last message. Use get_bot(botId) (accepting `@<name-slug>`, `@<id>`, or bare ID/slug) after discovering a candidate to read its full untruncated about description and complete public profile/status. To create a new direct team member (top-level team leaders only), call list_bot_templates first and then create_bot with an assigned template. Private bot config (rules, skills, routines, workflows, tasks, attachments, prompts, or settings) is never searched or returned.',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['team', 'children', 'descendants', 'peers', 'all'],
          description:
            'Which bots to list: "team" (default, same-team roster), "children", "descendants", "peers" (other top-level bots for team leaders; team leader and external top-level peers for team members), or "all" (all other visible bots).',
        },
        search: {
          type: 'string',
          description:
            'Optional case-insensitive term search over bot name, full stored about, and bot ID. All whitespace-separated terms must match; empty/whitespace is ignored. Never searches private config (rules, skills, routines, workflows, tasks, attachments).',
        },
        section: {
          type: 'string',
          description:
            'Optional case-insensitive exact match against effective section name (custom section name such as "Support", or "Ungrouped") or custom section ID. Sub-bots inherit their root parent’s section; pinned bots retain their assigned section; empty/whitespace is ignored.',
        },
        includeDescendants: {
          type: 'boolean',
          description: 'Deprecated alias for scope: "descendants" when true (ignored if scope is provided).',
        },
      },
      additionalProperties: false,
    },
    prepareArguments(args: unknown) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return args
      const rec = args as Record<string, unknown>
      if (typeof rec.scope === 'string' && rec.scope.trim().toLowerCase() === 'channel') {
        return { ...rec, scope: 'team' }
      }
      return args
    },
    summarize(args) {
      return toolSummary('list_bots', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const resolved = resolveListBotsScope(params)
      if (!resolved.ok) {
        return {
          text: resolved.reason,
          details: { code: 'invalid_args', reason: resolved.reason },
          isError: true,
        }
      }
      const filtersCheck = resolveListBotsFilters(params)
      if (!filtersCheck.ok) {
        return {
          text: filtersCheck.reason,
          details: { code: 'invalid_args', reason: filtersCheck.reason },
          isError: true,
        }
      }
      const scope = resolved.scope
      const { filters } = filtersCheck
      const result = await options.listBots({
        callerBotId: ctx.botId,
        scope,
        ...(filters.search ? { search: filters.search } : {}),
        ...(filters.section ? { section: filters.section } : {}),
      })
      if (!result.ok) {
        return {
          text: result.reason,
          details: { code: result.code, reason: result.reason },
          isError: true,
        }
      }
      const effectiveSearch = result.search ?? filters.search
      const effectiveSection = result.section ?? filters.section
      const filterDetails = {
        ...(effectiveSearch ? { search: effectiveSearch } : {}),
        ...(effectiveSection ? { section: effectiveSection } : {}),
      }
      const singular =
        scope === 'team'
          ? 'team member'
          : scope === 'peers'
            ? 'peer bot'
            : scope === 'all'
              ? 'bot'
              : 'sub-bot'
      const plural =
        scope === 'team'
          ? 'team members'
          : scope === 'peers'
            ? 'peer bots'
            : scope === 'all'
              ? 'bots'
              : 'sub-bots'
      if (result.bots.length === 0) {
        let emptyText: string
        if (effectiveSearch || effectiveSection) {
          const filterParts = [`scope: "${scope}"`]
          if (effectiveSearch) filterParts.push(`search: "${effectiveSearch}"`)
          if (effectiveSection) filterParts.push(`section: "${effectiveSection}"`)
          const filterSummary = filterParts.join(', ')
          if ((scope === 'children' || scope === 'descendants') && result.callerIsSubBot) {
            emptyText = `Team members cannot have child sub-bots in flat teams (${filterSummary}). Use list_bots (scope: "team") to view team members.`
          } else {
            emptyText = `No ${plural} matched (${filterSummary}).`
          }
        } else if ((scope === 'children' || scope === 'descendants') && result.callerIsSubBot) {
          emptyText =
            'Team members cannot have child sub-bots in flat teams. Use list_bots (scope: "team") to view team members.'
        } else if (scope === 'team') {
          emptyText = 'No other members in this team.'
        } else if (scope === 'peers') {
          emptyText = 'No peer bots found.'
        } else if (scope === 'all' && result.callerIsSubBot) {
          emptyText = 'No other visible bots found.'
        } else if (scope === 'all') {
          emptyText = 'No peer or team members found.'
        } else if (scope === 'descendants') {
          emptyText = 'This team leader has no team members.'
        } else {
          emptyText = 'This team leader has no team members.'
        }
        const warningBlock =
          result.teamNameCollisions && result.teamNameCollisions.length > 0
            ? `\nWarning (team naming conflicts — rename affected members):\n${result.teamNameCollisions.map((c) => `- ${c.message}`).join('\n')}`
            : ''
        return {
          text: `${emptyText}${warningBlock}`,
          details: {
            scope,
            ...filterDetails,
            count: 0,
            bots: [],
            ...(result.teamNameCollisions?.length ? { teamNameCollisions: result.teamNameCollisions } : {}),
          },
        }
      }
      const lines = result.bots.map((b) => {
        const safeName = sanitizeInlineListText(b.name) || b.id
        const handleMeta: Pick<BotHandleMetadata, 'handle' | 'nameHandle'> | undefined =
          b.handle !== undefined ? { handle: b.handle, nameHandle: b.nameHandle ?? null } : undefined
        const handleDisplay = formatBotHandleDisplay({ id: b.id, name: b.name }, handleMeta)
        const safeSection = sanitizeInlineListText(b.section) || BOT_UNGROUPED_SECTION_NAME
        const last = b.lastMessage ? `last: "${sanitizeInlineListText(b.lastMessage)}"` : 'no messages yet'
        const disabledTag = b.disabled ? ', disabled' : ''
        const approvalTag = b.waitingApproval ? ', waiting approval' : ''
        const isCallerTeamLeader =
          b.relationship === 'leader' ||
          (b.relationship !== 'peer' &&
            Boolean(result.callerIsSubBot) &&
            (result.callerParentBotId !== undefined ? b.id === result.callerParentBotId : true))
        const relation =
          b.botKind === 'top-level'
            ? isCallerTeamLeader
              ? 'top-level, team leader'
              : 'top-level, peer'
            : (() => {
                const parentLabel =
                  b.parentBotName && b.parentBotId
                    ? `leader: ${sanitizeInlineListText(b.parentBotName)} (${b.parentBotId})`
                    : b.parentBotId
                      ? `leader: ${b.parentBotId}`
                      : 'leader: unknown'
                return `team member (sub-bot, depth ${b.depth}, ${parentLabel})`
              })()
        const aboutInline = sanitizeInlineListText(b.about)
        const aboutSuffix = aboutInline ? `, about: "${aboutInline}"` : ''
        const warningSuffix = b.teamNameWarning ? ` [WARNING: ${b.teamNameWarning}]` : ''
        return `- ${safeName} (${handleDisplay}) — ${relation}, section: ${safeSection}, ${b.state}${disabledTag}${approvalTag}, unread: ${b.unread}, ${last}${aboutSuffix}${warningSuffix}`
      })
      const warningBanner =
        result.teamNameCollisions && result.teamNameCollisions.length > 0
          ? `\nWarning (team naming conflicts — rename affected members):\n${result.teamNameCollisions.map((c) => `- ${c.message}`).join('\n')}`
          : ''
      return {
        text: `Found ${result.bots.length} ${result.bots.length === 1 ? singular : plural}:\n${lines.join('\n')}${warningBanner}`,
        details: {
          scope,
          ...filterDetails,
          count: result.bots.length,
          bots: result.bots,
          ...(result.teamNameCollisions?.length ? { teamNameCollisions: result.teamNameCollisions } : {}),
        },
      }
    },
  }

  const getBotTool: BotTool = {
    name: 'get_bot',
    label: 'Get bot',
    category: 'agent-management',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet:
      'Get full public profile (handles, full about, section, bot kind/parent, relationship) and live status for a visible bot by @handle or botId',
    description:
      'Retrieve the full public profile and live status snapshot for one visible bot by `@<id>` (stable), `@<name-slug>` (dynamic from current display name), or bare ID/slug (read-only, no side effects). Use after discovering a candidate with list_bots(search/section/scope) to read its complete untruncated about description (beyond list_bots’s 500-char preview) and verify handles (`handle`, `nameHandle`, `handles`), section, botKind ("top-level" or "sub-bot"), parentBotId, live-resolved parentBotName, relationship ("self", "peer", "leader", "sub-bot", or "team-member"), depth, and safe status/model fields before contacting it via permitted messaging tools. Visibility matches list_bots exactly: top-level team leaders may inspect self, direct team members, and top-level peers (never foreign team members); team members may inspect self, their team leader, fellow same-team members, and all external top-level peers (never foreign team members). Never returns private bot content (rules, skills, routines, workflows, tasks, attachments, knowledge, prompts, AGENTS.md/context, session history, tools/MCP configuration, or secrets), which remain leader/self-scoped through existing tools. Reading a bot does not grant permission to message it. Unlike team-scoped bot_status, get_bot returns full public profile/about/section details for any visible bot.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'The visible bot to inspect: `@<id>` (stable), `@<name-slug>` (dynamic), or a bare bot ID/slug.',
        },
      },
      required: ['botId'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('get_bot', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return {
          text: 'Invalid arguments: expected an object with a non-empty "botId" string.',
          details: { code: 'invalid_args' },
          isError: true,
        }
      }
      const params = args as Record<string, unknown>
      for (const key of Object.keys(params)) {
        if (key !== 'botId') {
          return {
            text: `Unknown parameter "${key}" in get_bot arguments. Only "botId" is accepted.`,
            details: { code: 'invalid_args' },
            isError: true,
          }
        }
      }
      if (typeof params.botId !== 'string' || !params.botId.trim()) {
        return {
          text: 'Invalid "botId": provide a non-empty bot ID or @handle string.',
          details: { code: 'invalid_args' },
          isError: true,
        }
      }
      const targetBotId = params.botId.trim()
      if (!options.getBot) {
        return {
          text: 'get_bot is not available in this context.',
          details: { code: 'not_found', reason: 'get_bot is not available in this context.' },
          isError: true,
        }
      }
      const result = await options.getBot({ callerBotId: ctx.botId, targetBotId })
      if (!result.ok) {
        return {
          text: result.reason,
          details: {
            code: result.code,
            reason: result.reason,
            ...(result.candidates ? { candidates: result.candidates } : {}),
          },
          isError: true,
        }
      }
      const b = result.bot
      const safeName = sanitizeInlineListText(b.name) || b.id
      const handleMeta: Pick<BotHandleMetadata, 'handle' | 'nameHandle'> | undefined =
        b.handle !== undefined ? { handle: b.handle, nameHandle: b.nameHandle ?? null } : undefined
      const handleDisplay = formatBotHandleDisplay({ id: b.id, name: b.name }, handleMeta)
      const handleNote = b.nameHandleShadowed
        ? ` (name handle shadowed by another bot’s ID; use ${b.handle ?? `@${b.id}`})`
        : b.nameHandleAmbiguous
          ? ` (name handle ambiguous; use ${b.handle ?? `@${b.id}`})`
          : ''
      const safeSection = sanitizeInlineListText(b.section) || BOT_UNGROUPED_SECTION_NAME
      const kindLine =
        b.botKind === 'sub-bot'
          ? (() => {
              const parentLabel =
                b.parentBotName && b.parentBotId
                  ? `${sanitizeInlineListText(b.parentBotName)} (${b.parentBotId})`
                  : b.parentBotId ?? 'unknown'
              return `sub-bot (depth ${b.depth}, parent: ${parentLabel})`
            })()
          : `top-level (depth ${b.depth})`
      const sectionLine = b.sectionId ? `${safeSection} (${b.sectionId})` : safeSection
      const stateLine = `${b.state}${b.disabled ? ' (disabled)' : ''}${b.compacting ? ' (compacting)' : ''}${b.waitingApproval ? ' (waiting for approval)' : ''}`
      const modelLine =
        b.backend === 'cli-agent'
          ? `cli-agent/${b.cliHarnessId ?? 'antigravity'}${b.cliModel ? ` (${b.cliModel})` : ' (default)'}${b.cliReasoningEffort ? `, effort: ${b.cliReasoningEffort}` : ''}`
          : formatModelLabel(b.model)
      const lastLine = b.lastMessage
        ? `${sanitizeInlineListText(b.lastMessage)}${b.lastMessageAt ? ` (${new Date(b.lastMessageAt).toISOString()})` : ''}`
        : 'none'
      const aboutLine = b.about
        ? b.about.includes('\n')
          ? `- About:\n${b.about}`
          : `- About: ${b.about}`
        : '- About: No description'
      const lines = [
        `Bot "${safeName}" (${handleDisplay})`,
        `- ID: ${b.id}`,
        ...(b.slug ? [`- Slug: ${b.slug}`] : []),
        ...(b.mention ? [`- Mention: ${b.mention}`] : []),
        `- Handles: ${handleDisplay}${handleNote}`,
        ...(b.teamNameWarning ? [`- Warning: ${b.teamNameWarning}`] : []),
        `- Kind: ${kindLine}`,
        `- Relationship: ${b.relationship}`,
        `- Section: ${sectionLine}`,
        `- State: ${stateLine}`,
        `- Disabled: ${b.disabled ? 'yes' : 'no'}`,
        `- Unread: ${b.unread}`,
        `- Queued: ${b.queuedCount}`,
        `- Model: ${modelLine}`,
        `- Last message: ${lastLine}`,
        aboutLine,
      ]
      return {
        text: lines.join('\n'),
        details: { bot: b },
      }
    },
  }

  const stopBotTool: BotTool = {
    name: 'stop_bot',
    label: 'Stop sub-bot',
    category: 'agent-management',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Abort a live run on one of this team leader’s direct team members (leader-only)',
    description:
      'Abort an active live run on one of this team leader’s direct team members. Accepts `@<id>` (stable), `@<name-slug>` (dynamic), or a bare ID/slug. Management is team-leader-only: team members cannot stop other bots.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'The direct team member whose live run should be stopped: `@<id>` (stable), `@<name-slug>` (dynamic), or a bare bot ID/slug.',
        },
      },
      required: ['botId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return typeof params.botId === 'string' ? params.botId.trim() : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { stopped: false, aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const targetBotId = typeof params.botId === 'string' ? params.botId.trim() : ''
      if (!targetBotId) {
        return {
          text: 'Provide a non-empty target botId or @handle.',
          details: { stopped: false, code: 'invalid_args' },
          isError: true,
        }
      }
      const result = await options.stopSubBot({ callerBotId: ctx.botId, targetBotId })
      if (!result.ok) {
        return {
          text: result.reason,
          details: {
            stopped: false,
            code: result.code,
            reason: result.reason,
            ...(result.candidates ? { candidates: result.candidates } : {}),
          },
          isError: true,
        }
      }
      return {
        text: result.wasRunning
          ? `Stopped live run for sub-bot "${result.botName}" (${result.botId}).`
          : `Sub-bot "${result.botName}" (${result.botId}) is already idle.`,
        activityDetail: `${result.botName} (${result.botId})${result.wasRunning ? '' : ' (idle)'}`,
        details: {
          stopped: result.wasRunning,
          botId: result.botId,
          botName: result.botName,
          wasRunning: result.wasRunning,
        },
      }
    },
  }

  const updateBotTool: BotTool = {
    name: 'update_bot',
    label: 'Update bot',
    category: 'agent-management',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    workflowEligible: false,
    botEligible: true,
    promptSnippet:
      'Update this bot or one of its direct team members (name, about, instructions, avatar emoji/color/image, model/CLI config, or MCP servers)',
    description:
      'Partially update the profile, behavior instructions, avatar appearance, model/CLI configuration, or MCP server assignments of this bot (when botId is omitted) or one of this team leader’s direct team members (leader-only; team members may only update themselves). `botId` accepts `@<id>` (stable), `@<name-slug>` (dynamic), or a bare ID/slug. Supports name, about, instructions (editable seeded behavior instructions rendered under ## Instructions in AGENTS.md, UTF-8 max 32 KiB, null/"" clears), avatarEmoji (single grapheme), avatarColor (palette color ID), avatarKind ("emoji" or "image"), avatarImagePath (local PNG/JPEG/WebP file up to 5 MB processed and stripped of metadata), removeAvatarImage (reverts to retained emoji+color), Pi model/reasoningEffort/mcpServers, or CLI cliModel/cliReasoningEffort. Backend, CLI harness, parentage, template assignments, template provenance, and top-level-only fields (pin/section) cannot be changed.',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'Optional target bot (`@<id>`, `@<name-slug>`, or bare ID/slug). Omit to update yourself; team leaders may specify one of their direct team members.',
        },
        name: {
          type: 'string',
          description:
            'Updated display name (1–80 characters; must include an ASCII letter/digit for its unique team @<slug>, must not use reserved "@all", and must be unique within the team).',
        },
        about: {
          type: 'string',
          description: 'Updated About description (Markdown).',
        },
        instructions: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Updated behavior instructions rendered under ## Instructions in AGENTS.md (UTF-8 max 32 KiB; null/"" clears).',
        },
        avatarEmoji: {
          type: 'string',
          description: 'Updated retained avatar emoji (exactly one visible Unicode grapheme cluster).',
        },
        avatarColor: {
          type: 'string',
          enum: [...BOT_AVATAR_COLOR_IDS],
          description: `Updated avatar background/badge palette color ID (${BOT_AVATAR_COLOR_IDS.join(' | ')}). Retained behind active images.`,
        },
        avatarKind: {
          type: 'string',
          enum: [...BOT_AVATAR_KINDS],
          description:
            'Avatar display mode: "emoji" (reverts to retained emoji + color and removes active image) or "image" (requires avatarImagePath or an existing uploaded image).',
        },
        avatarImagePath: {
          type: 'string',
          description:
            'Local readable static PNG, JPEG, or WebP file path (up to 5 MB) to process, normalize, strip metadata, and set as the avatar image.',
        },
        removeAvatarImage: {
          type: 'boolean',
          description: 'When true, deletes the active avatar image and reverts to the retained emoji and color.',
        },
        model: {
          description:
            'Pi-backed bots only: model override ({ provider, id }, "provider/id", "id", or null/"" to use app default).',
          oneOf: [
            { type: 'string' },
            { type: 'null' },
            {
              type: 'object',
              properties: {
                provider: { type: 'string' },
                id: { type: 'string' },
              },
              required: ['provider', 'id'],
              additionalProperties: false,
            },
          ],
        },
        reasoningEffort: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Pi-backed bots only: reasoning effort override (or null/"" to use default).',
        },
        cliModel: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'CLI-backed bots only: CLI model identifier passed via --model (or null/"" to clear).',
        },
        cliReasoningEffort: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: `CLI-backed bots only: CLI reasoning effort (${ANTIGRAVITY_CLI_REASONING_EFFORTS.join(' | ')}, or null/"" to clear).`,
        },
        mcpServers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Pi-backed bots only: array of profile MCP server names assigned to the target bot.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('update_bot', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { updated: false, aborted: true }, isError: true }
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return {
          text: 'Invalid arguments: expected an object with at least one field to update.',
          details: { updated: false, code: 'invalid_args' },
          isError: true,
        }
      }
      const params = args as Record<string, unknown>

      for (const key of Object.keys(params)) {
        if (key === 'adminAccess' || key === 'admin_access') {
          return {
            text: `Field "${key}" is owner-only and cannot be modified via update_bot. Only the human user can grant or revoke Admin access in the Edit bot dialog.`,
            details: { updated: false, code: 'invalid_args', field: key },
            isError: true,
          }
        }
        if (key === 'disabled' || key === 'enabled') {
          return {
            text: `Field "${key}" is owner-only and cannot be modified via update_bot. Only the human user can disable or enable a bot from Desktop or Remote Web.`,
            details: { updated: false, code: 'invalid_args', field: key },
            isError: true,
          }
        }
        if (BOT_UPDATE_FORBIDDEN_TEMPLATE_KEYS.has(key)) {
          return {
            text: `Field "${key}" is owner-only/immutable and cannot be modified via update_bot. Template assignments and provenance are managed by the owner in Preferences and Edit bot.`,
            details: { updated: false, code: 'invalid_args', field: key },
            isError: true,
          }
        }
        if (key === 'parentBotId') {
          return {
            text: 'Bot parentage ("parentBotId") is immutable and cannot be changed.',
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        if (UPDATE_BOT_IMMUTABLE_BACKEND_KEYS.has(key)) {
          return {
            text: 'Changing a bot’s implementation backend or CLI harness after creation is not supported.',
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        if (UPDATE_BOT_TOP_LEVEL_ONLY_KEYS.has(key)) {
          return {
            text: `Top-level-only field "${key}" cannot be modified via update_bot.`,
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        if (!UPDATE_BOT_ALLOWED_KEYS.has(key)) {
          return {
            text: `Unknown field "${key}" in update_bot arguments.`,
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
      }

      let targetBotId: string | undefined
      if (params.botId !== undefined && params.botId !== null) {
        if (typeof params.botId !== 'string' || !params.botId.trim()) {
          return {
            text: 'Invalid "botId": provide a non-empty bot ID string, or omit "botId" to target yourself.',
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        targetBotId = params.botId.trim()
      }

      const patch: UpdateBotFromToolPatch = {}
      let mutableFieldCount = 0

      if (params.name !== undefined) {
        if (typeof params.name !== 'string') {
          return { text: 'Invalid "name": expected a string.', details: { updated: false, code: 'invalid_args' }, isError: true }
        }
        const trimmedName = params.name.trim()
        const nameErr = botNameLengthError(trimmedName)
        if (nameErr) {
          return { text: nameErr, details: { updated: false, code: 'invalid_args' }, isError: true }
        }
        patch.name = trimmedName
        mutableFieldCount++
      }

      if (params.about !== undefined) {
        if (typeof params.about !== 'string') {
          return { text: 'Invalid "about": expected a string.', details: { updated: false, code: 'invalid_args' }, isError: true }
        }
        patch.about = params.about
        mutableFieldCount++
      }

      if (params.instructions !== undefined) {
        const instrCheck = validateBotInstructions(params.instructions)
        if (!instrCheck.ok) {
          return { text: instrCheck.error, details: { updated: false, code: 'invalid_args' }, isError: true }
        }
        patch.instructions = instrCheck.value
        mutableFieldCount++
      }

      if (params.avatarEmoji !== undefined) {
        const emojiCheck = validateBotAvatarEmoji(params.avatarEmoji)
        if (!emojiCheck.ok) {
          return { text: emojiCheck.error, details: { updated: false, code: 'invalid_args' }, isError: true }
        }
        patch.avatarEmoji = emojiCheck.emoji
        mutableFieldCount++
      }

      if (params.avatarColor !== undefined) {
        if (!isValidBotAvatarColor(params.avatarColor)) {
          return {
            text: `Invalid avatarColor "${String(params.avatarColor)}". Valid colors: ${BOT_AVATAR_COLOR_IDS.join(', ')}.`,
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        patch.avatarColor = params.avatarColor
        mutableFieldCount++
      }

      if (params.avatarKind !== undefined) {
        if (!isValidBotAvatarKind(params.avatarKind)) {
          return {
            text: `Invalid avatarKind "${String(params.avatarKind)}". Expected "emoji" or "image".`,
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        patch.avatarKind = params.avatarKind
        mutableFieldCount++
      }

      if (params.avatarImagePath !== undefined) {
        if (typeof params.avatarImagePath !== 'string' || !params.avatarImagePath.trim()) {
          return {
            text: 'Invalid "avatarImagePath": provide a non-empty local file path.',
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        patch.avatarImagePath = params.avatarImagePath.trim()
        mutableFieldCount++
      }

      if (params.removeAvatarImage !== undefined) {
        if (typeof params.removeAvatarImage !== 'boolean') {
          return {
            text: 'Invalid "removeAvatarImage": expected a boolean.',
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        if (params.removeAvatarImage) {
          patch.removeAvatarImage = true
          mutableFieldCount++
        }
      }

      if (patch.avatarImagePath && patch.removeAvatarImage) {
        return {
          text: 'Cannot specify both "avatarImagePath" and "removeAvatarImage: true" in the same update_bot call.',
          details: { updated: false, code: 'invalid_args' },
          isError: true,
        }
      }
      if (patch.avatarImagePath && patch.avatarKind === 'emoji') {
        return {
          text: 'Cannot set "avatarKind" to "emoji" while also providing "avatarImagePath".',
          details: { updated: false, code: 'invalid_args' },
          isError: true,
        }
      }
      if (patch.avatarKind === 'image' && patch.removeAvatarImage) {
        return {
          text: 'Cannot set "avatarKind" to "image" while also setting "removeAvatarImage: true".',
          details: { updated: false, code: 'invalid_args' },
          isError: true,
        }
      }

      const hasPiField =
        params.model !== undefined || params.reasoningEffort !== undefined || params.mcpServers !== undefined
      const hasCliField = params.cliModel !== undefined || params.cliReasoningEffort !== undefined
      if (hasPiField && hasCliField) {
        return {
          text: 'Cannot mix Pi fields (model, reasoningEffort, mcpServers) with CLI fields (cliModel, cliReasoningEffort) in the same update_bot call.',
          details: { updated: false, code: 'invalid_args' },
          isError: true,
        }
      }

      if (params.model !== undefined) {
        const parsedModel = parseCreateBotModelArg(params.model)
        if (!parsedModel.ok) {
          return { text: parsedModel.reason, details: { updated: false, code: 'invalid_args' }, isError: true }
        }
        patch.model = parsedModel.model
        mutableFieldCount++
      }

      if (params.reasoningEffort !== undefined) {
        if (params.reasoningEffort === null || params.reasoningEffort === '') {
          patch.reasoningEffort = null
        } else {
          const valid = validReasoningEffort(params.reasoningEffort)
          if (!valid) {
            return {
              text: `Invalid reasoningEffort "${String(params.reasoningEffort)}" for Pi bot.`,
              details: { updated: false, code: 'invalid_args' },
              isError: true,
            }
          }
          patch.reasoningEffort = valid
        }
        mutableFieldCount++
      }

      if (params.cliModel !== undefined) {
        const cliModelCheck = validateCliBotModel(params.cliModel)
        if (!cliModelCheck.ok) {
          return { text: cliModelCheck.error, details: { updated: false, code: 'invalid_args' }, isError: true }
        }
        patch.cliModel = cliModelCheck.value
        mutableFieldCount++
      }

      if (params.cliReasoningEffort !== undefined) {
        const cliEffortCheck = validateCliBotReasoningEffort(params.cliReasoningEffort, 'antigravity')
        if (!cliEffortCheck.ok) {
          return { text: cliEffortCheck.error, details: { updated: false, code: 'invalid_args' }, isError: true }
        }
        patch.cliReasoningEffort = cliEffortCheck.value
        mutableFieldCount++
      }

      if (params.mcpServers !== undefined) {
        if (!Array.isArray(params.mcpServers)) {
          return {
            text: 'Invalid "mcpServers": expected an array of MCP server name strings.',
            details: { updated: false, code: 'invalid_args' },
            isError: true,
          }
        }
        const normalized: string[] = []
        const seen = new Set<string>()
        for (const entry of params.mcpServers) {
          if (typeof entry !== 'string' || !entry.trim()) {
            return {
              text: 'Invalid "mcpServers": every server name must be a non-empty string.',
              details: { updated: false, code: 'invalid_args' },
              isError: true,
            }
          }
          const trimmed = entry.trim()
          if (!seen.has(trimmed)) {
            seen.add(trimmed)
            normalized.push(trimmed)
          }
        }
        patch.mcpServers = normalized
        mutableFieldCount++
      }

      if (mutableFieldCount === 0) {
        return {
          text: 'Provide at least one mutable field to update (name, about, instructions, avatarEmoji, avatarColor, avatarKind, avatarImagePath, removeAvatarImage: true, model, reasoningEffort, cliModel, cliReasoningEffort, or mcpServers).',
          details: { updated: false, code: 'invalid_args' },
          isError: true,
        }
      }

      if (!options.updateBot) {
        return {
          text: 'update_bot is not available in this context.',
          details: { updated: false, code: 'error' },
          isError: true,
        }
      }

      const result = await options.updateBot({
        callerBotId: ctx.botId,
        callerHomeDir: ctx.homeDir,
        ...(targetBotId ? { targetBotId } : {}),
        patch,
        signal: ctx.signal,
      })

      if (!result.ok) {
        return {
          text: redact(result.reason),
          activityError: redact(result.reason),
          details: {
            updated: false,
            code: result.code,
            reason: redact(result.reason),
            ...(result.candidates ? { candidates: result.candidates } : {}),
            ...(result.conflict ? { conflict: result.conflict } : {}),
          },
          isError: true,
        }
      }

      const { bot, isSelf, changedFields, renamedFrom } = result
      const targetDesc = isSelf ? `self "${bot.name}" (${bot.id})` : `sub-bot "${bot.name}" (${bot.id})`
      const changedList = changedFields.length > 0 ? changedFields.join(', ') : 'no changes'
      const avatarSummary =
        bot.avatarKind === 'image'
          ? `image (color: ${bot.avatarColor}, retained emoji: ${bot.avatarEmoji})`
          : `emoji ${bot.avatarEmoji} (color: ${bot.avatarColor})`
      const backendSummary =
        bot.backend === 'cli-agent'
          ? `cli-agent/${bot.cliHarnessId ?? 'antigravity'} (cliModel: ${bot.cliModel ?? 'default'}, cliReasoningEffort: ${bot.cliReasoningEffort ?? 'default'})`
          : `pi (model: ${formatModelLabel(bot.model)}, reasoningEffort: ${bot.reasoningEffort ?? 'default'}, mcpServers: ${bot.mcpServers.length > 0 ? bot.mcpServers.join(', ') : 'none'})`
      const lines = [
        `Updated ${targetDesc}.`,
        `- Changed fields: ${changedList}`,
        ...(renamedFrom ? [`- Renamed from: "${renamedFrom}" -> "${bot.name}"`] : []),
        `- Avatar: ${avatarSummary}`,
        `- Backend: ${backendSummary}`,
      ]
      const activityDetail = redact(`Updated ${targetDesc}: ${changedList}`)
      return {
        text: lines.join('\n'),
        activityDetail,
        details: {
          updated: true,
          isSelf,
          changedFields,
          ...(renamedFrom ? { renamedFrom } : {}),
          bot,
        },
      }
    },
  }

  return [listBotTemplatesTool, createBotTool, updateBotTool, botStatusTool, listBotsTool, getBotTool, stopBotTool]
}

/** Register the seven `agent-management` sub-bot, template discovery, and monitoring tools into `registry`. */
export function registerSubBotTools(registry: BotToolRegistry, options: CreateSubBotToolsOptions): void {
  registry.registerAll(createSubBotTools(options))
}
