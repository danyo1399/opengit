/**
 * Shared Effective-Skill Resolver & Collision Validator (FR-7, FR-8, FR-13..FR-16,
 * FR-20, FR-22, TR-3, TR-5, TR-9, TR-11).
 *
 * Single source of truth consumed by:
 * - `AGENTS.md` `## Skills` catalog generation
 * - `list_skills`, `get_skill`, `run_skill_script`, `bot_read_attachment`
 * - `add_skill` / `remove_skill` local-only collision/protection checks
 * - Skill Library UI & Bot Knowledge panel inclusion/conflict states
 */
import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  detectSkillScriptRuntime,
  normalizeSkillNameKey,
  type BotAttachmentRecord,
  type BotKnowledgeItem,
  type BotPromptSkill,
  type BotStaleSkillNotice,
  type StaleSkillUnavailableReason,
} from '../shared/bots'
import {
  evaluateEffectiveSkillInclusion,
  formatSkillHandle,
  parseSkillHandle,
  type BotSkillInclusionItem,
  type BotSkillInclusionMode,
  type ExternalSkillFileEntry,
  type ExternalSkillSourceRecord,
  type ExternalSkillSummary,
  type ProfileSkillAmendmentDetail,
  type ProfileSkillAttachmentRecord,
  type ProfileSkillBotRef,
  type ProfileSkillSummary,
  type SharedSkillSourceKind,
  type SkillConflictInfo,
  type SkillSourceKind,
} from '../shared/skillLibrary'
import type { BotsDb } from './botsDb'
import type {
  BotSkillAmendmentRowRecord,
  BotSkillInclusionRowRecord,
  ProfileExternalSkillRowRecord,
  ProfileSkillRowRecord,
  ProfileSkillSourceRowRecord,
} from './skillLibraryDb'

export type EffectiveSkillEntry =
  | {
      source: 'local'
      handle: string
      localId: number
      name: string
      nameKey: string
      description: string
      content: string
      updatedAt: number
      lastUsedAt: number | null
      inclusionOrigin: 'local'
      readOnly: false
      knowledgeItem: BotKnowledgeItem
    }
  | {
      source: 'library'
      handle: string
      libraryId: number
      name: string
      nameKey: string
      description: string
      content: string
      updatedAt: number
      lastUsedAt: number | null
      inclusionOrigin: 'explicit' | 'inherited'
      readOnly: true
      profileSkill: ProfileSkillRowRecord
      amendment: BotSkillAmendmentRowRecord | null
    }
  | {
      source: 'external'
      handle: string
      externalId: string
      sourceId: string
      sourceLabel: string
      relativePath: string
      folderPath: string
      skillMdPath: string
      name: string
      nameKey: string
      description: string
      content: string
      manifest: ExternalSkillFileEntry[]
      updatedAt: number
      lastUsedAt: number | null
      inclusionOrigin: 'explicit' | 'inherited'
      readOnly: true
      externalSkill: ProfileExternalSkillRowRecord
    }

export interface EffectiveSkillResolutionForBot {
  effective: EffectiveSkillEntry[]
  /** External skills included for this bot that collided with a local/library/other-external skill after external edits. */
  conflictedExternalById: Map<string, string>
}

export interface SkillCollisionDetail {
  botId: string
  botName: string
  conflictingSkillName: string
  conflictingSource: SkillSourceKind
}

function sourceSortOrder(source: SkillSourceKind): number {
  if (source === 'local') return 0
  if (source === 'library') return 1
  return 2
}

/**
 * Deterministic `AGENTS.md` ordering across combined local + library + external skills (TR-5):
 * 1. `updatedAt DESC` (preserving existing local skill recency-of-edit order)
 * 2. When both are local: `localId DESC` (100% backward compatible with existing `updated_at DESC, id DESC`)
 * 3. When both are library: `libraryId DESC`
 * 4. Source priority: `local` before `library` before `external`
 * 5. Normalized `name ASC`
 * 6. `handle ASC`
 */
export function sortEffectiveSkillsForAgentsMd(skills: readonly EffectiveSkillEntry[]): EffectiveSkillEntry[] {
  return [...skills].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    if (a.source === 'local' && b.source === 'local') return b.localId - a.localId
    if (a.source === 'library' && b.source === 'library') return b.libraryId - a.libraryId
    const srcDiff = sourceSortOrder(a.source) - sourceSortOrder(b.source)
    if (srcDiff !== 0) return srcDiff
    const nameDiff = a.name.localeCompare(b.name)
    if (nameDiff !== 0) return nameDiff
    return a.handle.localeCompare(b.handle)
  })
}

/** Deterministic recency ordering for `list_skills` when `query` is omitted. */
export function sortEffectiveSkillsByRecency(skills: readonly EffectiveSkillEntry[]): EffectiveSkillEntry[] {
  return [...skills].sort((a, b) => {
    const aTime = a.lastUsedAt ?? a.updatedAt
    const bTime = b.lastUsedAt ?? b.updatedAt
    if (aTime !== bTime) return bTime - aTime
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    if (a.source === 'local' && b.source === 'local') return b.localId - a.localId
    const srcDiff = sourceSortOrder(a.source) - sourceSortOrder(b.source)
    if (srcDiff !== 0) return srcDiff
    return a.name.localeCompare(b.name)
  })
}

function indexInclusions(
  rows: readonly BotSkillInclusionRowRecord[],
): Map<string, BotSkillInclusionRowRecord> {
  const map = new Map<string, BotSkillInclusionRowRecord>()
  for (const row of rows) {
    map.set(`${row.skillSource}:${row.skillRefId}`, row)
  }
  return map
}

/**
 * Resolve the complete effective skill set for one bot (local + included library +
 * included valid non-conflicting external skills).
 */
export function resolveEffectiveSkillsForBot(db: BotsDb, botId: string): EffectiveSkillResolutionForBot {
  const localSkills = db.listSkillsForAgentsMd(botId)
  const profileSkills = db.skillLibrary.listProfileSkills()
  const sources = db.skillLibrary.listSources()
  const sourceById = new Map<string, ProfileSkillSourceRowRecord>()
  for (const s of sources) sourceById.set(s.id, s)
  const externalSkills = db.skillLibrary.listExternalSkills()
  const inclusions = indexInclusions(db.skillLibrary.listInclusionsForBot(botId))
  const amendmentsBySkillId = new Map<number, BotSkillAmendmentRowRecord>()
  for (const am of db.skillLibrary.listAmendmentsForBot(botId)) {
    amendmentsBySkillId.set(am.profileSkillId, am)
  }

  const effective: EffectiveSkillEntry[] = []
  const occupiedKeys = new Map<string, { source: SkillSourceKind; name: string }>()
  const conflictedExternalById = new Map<string, string>()

  // 1. Bot-local skills always take precedence over drifted external names.
  for (const item of localSkills) {
    const name = (item.name ?? '').trim()
    if (!name) continue
    const nameKey = normalizeSkillNameKey(name)
    effective.push({
      source: 'local',
      handle: formatSkillHandle('local', item.id),
      localId: item.id,
      name,
      nameKey,
      description: item.description ?? '',
      content: item.content,
      updatedAt: item.updatedAt,
      lastUsedAt: item.lastUsedAt,
      inclusionOrigin: 'local',
      readOnly: false,
      knowledgeItem: item,
    })
    if (nameKey) occupiedKeys.set(nameKey, { source: 'local', name })
  }

  // 2. Included managed library skills.
  for (const lib of profileSkills) {
    const inc = inclusions.get(`library:${lib.id}`)
    const mode: BotSkillInclusionMode = inc?.mode ?? 'inherit'
    const evalRes = evaluateEffectiveSkillInclusion(lib.includeInAllBots, mode)
    if (!evalRes.effective) continue
    const nameKey = lib.nameKey || normalizeSkillNameKey(lib.name)
    effective.push({
      source: 'library',
      handle: formatSkillHandle('library', lib.id),
      libraryId: lib.id,
      name: lib.name,
      nameKey,
      description: lib.description,
      content: lib.content,
      updatedAt: lib.updatedAt,
      lastUsedAt: inc?.lastUsedAt ?? null,
      inclusionOrigin: evalRes.includedViaAllBots ? 'inherited' : 'explicit',
      readOnly: true,
      profileSkill: lib,
      amendment: amendmentsBySkillId.get(lib.id) ?? null,
    })
    if (nameKey) occupiedKeys.set(nameKey, { source: 'library', name: lib.name })
  }

  // 3. Included valid external skills from enabled sources (detect external drift conflicts per FR-16/FR-22).
  const candidateExternals: Array<{
    ext: ProfileExternalSkillRowRecord
    sourceRec: ProfileSkillSourceRowRecord
    inc: BotSkillInclusionRowRecord | undefined
    includedViaAllBots: boolean
    nameKey: string
  }> = []
  const externalCountByKey = new Map<string, number>()

  for (const ext of externalSkills) {
    const sourceRec = sourceById.get(ext.sourceId)
    if (!sourceRec || !sourceRec.enabled) continue
    if (ext.status !== 'valid' || !ext.name || !ext.nameKey) continue
    const inc = inclusions.get(`external:${ext.id}`)
    const mode: BotSkillInclusionMode = inc?.mode ?? 'inherit'
    const evalRes = evaluateEffectiveSkillInclusion(ext.includeInAllBots, mode)
    if (!evalRes.effective) continue
    candidateExternals.push({
      ext,
      sourceRec,
      inc,
      includedViaAllBots: evalRes.includedViaAllBots,
      nameKey: ext.nameKey,
    })
    externalCountByKey.set(ext.nameKey, (externalCountByKey.get(ext.nameKey) ?? 0) + 1)
  }

  for (const cand of candidateExternals) {
    const existingOwner = occupiedKeys.get(cand.nameKey)
    if (existingOwner) {
      conflictedExternalById.set(
        cand.ext.id,
        `Conflicts with ${existingOwner.source === 'local' ? 'bot-local' : 'Skill Library'} skill "${existingOwner.name}" on this bot.`,
      )
      continue
    }
    if ((externalCountByKey.get(cand.nameKey) ?? 0) > 1) {
      conflictedExternalById.set(
        cand.ext.id,
        `Conflicts with another active external skill named "${cand.ext.name}" on this bot.`,
      )
      continue
    }
    effective.push({
      source: 'external',
      handle: formatSkillHandle('external', cand.ext.id),
      externalId: cand.ext.id,
      sourceId: cand.ext.sourceId,
      sourceLabel: cand.sourceRec.label,
      relativePath: cand.ext.relativePath,
      folderPath: cand.ext.folderPath,
      skillMdPath: cand.ext.skillMdPath,
      name: cand.ext.name!,
      nameKey: cand.nameKey,
      description: cand.ext.description ?? '',
      content: cand.ext.content,
      manifest: cand.ext.manifest,
      updatedAt: cand.ext.updatedAt,
      lastUsedAt: cand.inc?.lastUsedAt ?? null,
      inclusionOrigin: cand.includedViaAllBots ? 'inherited' : 'explicit',
      readOnly: true,
      externalSkill: cand.ext,
    })
    occupiedKeys.set(cand.nameKey, { source: 'external', name: cand.ext.name! })
  }

  return { effective, conflictedExternalById }
}

/** Return pre-ordered `BotPromptSkill[]` for `renderBotAgentsMd` (TR-5). */
export function listEffectiveSkillsForAgentsMd(db: BotsDb, botId: string): BotPromptSkill[] {
  const { effective } = resolveEffectiveSkillsForBot(db, botId)
  return sortEffectiveSkillsForAgentsMd(effective).map((entry) => ({
    name: entry.name,
    description: entry.description,
  }))
}

/** Search or list a bot's effective skills for `list_skills` (FR-7, FR-20). */
export function searchEffectiveSkillsForBot(
  db: BotsDb,
  botId: string,
  options: { query?: string; limit?: number; touch?: boolean; now?: number } = {},
): EffectiveSkillEntry[] {
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)))
  const query = options.query?.trim() ?? ''
  const shouldTouch = options.touch !== false
  const now = options.now ?? Date.now()

  const { effective } = resolveEffectiveSkillsForBot(db, botId)
  if (effective.length === 0) return []

  let results: EffectiveSkillEntry[]
  if (!query) {
    results = sortEffectiveSkillsByRecency(effective).slice(0, limit)
  } else {
    const byHandle = new Map<string, EffectiveSkillEntry>()
    for (const item of effective) byHandle.set(item.handle, item)

    const ranked = new Map<string, { item: EffectiveSkillEntry; rank: number }>()

    // 1. Local FTS matches (don't touch inside searchKnowledge; we touch merged results once below).
    const localHits = db.searchKnowledge(botId, { kind: 'skill', query, limit: 50, touch: false })
    localHits.forEach((item, idx) => {
      const handle = formatSkillHandle('local', item.id)
      const eff = byHandle.get(handle)
      if (eff) ranked.set(handle, { item: eff, rank: idx })
    })

    // 2. Managed library FTS matches filtered to this bot's effective set.
    const libHits = db.skillLibrary.searchProfileSkillsWithRank(query, 50)
    for (const hit of libHits) {
      const handle = formatSkillHandle('library', hit.skill.id)
      const eff = byHandle.get(handle)
      if (eff && !ranked.has(handle)) {
        ranked.set(handle, { item: eff, rank: hit.rank })
      }
    }

    // 3. External FTS matches filtered to this bot's effective set.
    const extHits = db.skillLibrary.searchExternalSkillsWithRank(query, 50)
    for (const hit of extHits) {
      const handle = formatSkillHandle('external', hit.skill.id)
      const eff = byHandle.get(handle)
      if (eff && !ranked.has(handle)) {
        ranked.set(handle, { item: eff, rank: hit.rank })
      }
    }

    // 4. Active per-bot amendment matches (summary/content, including combined skill+amendment queries).
    const terms: string[] = []
    const tokenPattern = /"([^"]+)"|(\S+)/g
    let tokenMatch: RegExpExecArray | null
    while ((tokenMatch = tokenPattern.exec(query)) !== null) {
      const rawTerm = (tokenMatch[1] ?? tokenMatch[2] ?? '').trim().toLowerCase()
      if (rawTerm && /[\p{L}\p{N}]/u.test(rawTerm)) terms.push(rawTerm)
    }
    const lowerQuery = query.toLowerCase()
    const strictAmendmentMatches: Array<{ item: EffectiveSkillEntry; rank: number }> = []
    const fallbackAmendmentMatches: Array<{ item: EffectiveSkillEntry; rank: number }> = []

    for (const eff of effective) {
      if (eff.source !== 'library' || !eff.amendment || ranked.has(eff.handle)) continue
      const summaryLower = eff.amendment.summary.toLowerCase()
      const contentLower = eff.amendment.content.toLowerCase()
      const amendmentOnly = `${summaryLower}\n${contentLower}`
      const combined = `${eff.name.toLowerCase()}\n${eff.description.toLowerCase()}\n${eff.content.toLowerCase()}\n${amendmentOnly}`
      if (terms.length === 0) {
        if (amendmentOnly.includes(lowerQuery)) {
          strictAmendmentMatches.push({ item: eff, rank: summaryLower.includes(lowerQuery) ? -0.5 : 0 })
        }
      } else if (terms.every((t) => combined.includes(t)) && terms.some((t) => amendmentOnly.includes(t))) {
        const hitsSummary = terms.some((t) => summaryLower.includes(t))
        strictAmendmentMatches.push({ item: eff, rank: hitsSummary ? -0.5 : 0 })
      } else if (terms.length > 1 && terms.some((t) => amendmentOnly.includes(t))) {
        fallbackAmendmentMatches.push({ item: eff, rank: 1 })
      }
    }

    const chosenAmendmentMatches =
      strictAmendmentMatches.length > 0
        ? strictAmendmentMatches
        : ranked.size === 0
          ? fallbackAmendmentMatches
          : []
    for (const match of chosenAmendmentMatches) {
      ranked.set(match.item.handle, match)
    }

    results = [...ranked.values()]
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank
        const aTime = a.item.lastUsedAt ?? a.item.updatedAt
        const bTime = b.item.lastUsedAt ?? b.item.updatedAt
        if (aTime !== bTime) return bTime - aTime
        return a.item.name.localeCompare(b.item.name)
      })
      .slice(0, limit)
      .map((entry) => entry.item)
  }

  if (shouldTouch && results.length > 0) {
    touchEffectiveSkills(db, botId, results, now)
    results = results.map((item) => ({ ...item, lastUsedAt: now }))
  }
  return results
}

export function touchEffectiveSkills(
  db: BotsDb,
  botId: string,
  entries: readonly EffectiveSkillEntry[],
  now = Date.now(),
): void {
  for (const item of entries) {
    if (item.source === 'local') {
      db.getKnowledge(botId, { id: item.localId, kind: 'skill', touch: true, now })
    } else if (item.source === 'library') {
      db.skillLibrary.touchInclusionLastUsed(botId, 'library', String(item.libraryId), now)
      db.skillLibrary.touchProfileSkill(item.libraryId, now)
    } else {
      db.skillLibrary.touchInclusionLastUsed(botId, 'external', item.externalId, now)
    }
  }
}

export type ResolveSingleEffectiveSkillResult =
  | { ok: true; skill: EffectiveSkillEntry }
  | {
      ok: false
      error: string
      ambiguous?: boolean
      notIncluded?: boolean
      skillSource?: SkillSourceKind
      skillRefId?: string
    }

/**
 * Resolve one skill within a bot's EFFECTIVE skills by:
 * - prefixed handle (`local:<id>`, `library:<id>`, `external:<id>`)
 * - numeric local id (`id` or numeric string)
 * - normalized slug `name`
 */
export function resolveSingleEffectiveSkill(
  db: BotsDb,
  botId: string,
  lookup: { id?: number | string | null; name?: string | null; touch?: boolean; now?: number },
): ResolveSingleEffectiveSkillResult {
  const { effective } = resolveEffectiveSkillsForBot(db, botId)
  const rawName = typeof lookup.name === 'string' ? lookup.name.trim() : ''
  const rawIdStr =
    typeof lookup.id === 'number'
      ? String(lookup.id)
      : typeof lookup.id === 'string'
        ? lookup.id.trim()
        : ''

  if (!rawName && !rawIdStr) {
    return { ok: false, error: 'Provide either a skill name, handle, or numeric id.' }
  }

  const findByToken = (
    token: string,
  ): { match: EffectiveSkillEntry | null; ambiguous?: boolean; error?: string; notIncluded?: boolean; source?: SkillSourceKind; refId?: string } => {
    const parsedHandle = parseSkillHandle(token)
    if (parsedHandle) {
      const canonical = formatSkillHandle(parsedHandle.source, parsedHandle.id)
      const hit = effective.find((e) => e.handle === canonical) ?? null
      if (hit) return { match: hit }
      return {
        match: null,
        notIncluded: true,
        source: parsedHandle.source,
        refId: parsedHandle.id,
        error:
          parsedHandle.source === 'local'
            ? `Skill #${parsedHandle.id} was not found for this bot.`
            : `Skill "${canonical}" is not included for this bot.`,
      }
    }

    const isNumeric = /^\d+$/.test(token)
    const numericId = isNumeric ? Number(token) : null
    const targetKey = normalizeSkillNameKey(token)
    const byName = effective.find((e) => e.name === token || (targetKey && e.nameKey === targetKey)) ?? null
    const byLocalId =
      numericId !== null && Number.isSafeInteger(numericId) && numericId > 0
        ? effective.find(
            (e): e is Extract<EffectiveSkillEntry, { source: 'local' }> =>
              e.source === 'local' && e.localId === numericId,
          ) ?? null
        : null

    if (byName && byLocalId && byName.handle !== byLocalId.handle) {
      return {
        match: null,
        ambiguous: true,
        error: `Ambiguous skill lookup "${token}": matches both skill #${byLocalId.localId} ("${byLocalId.name}") and skill "${byName.name}" (${byName.handle}).`,
      }
    }
    return { match: byName ?? byLocalId }
  }

  let matched: EffectiveSkillEntry | null = null
  if (rawIdStr && rawName) {
    const idRes = findByToken(rawIdStr)
    if (idRes.ambiguous) return { ok: false, error: idRes.error!, ambiguous: true }
    const nameRes = findByToken(rawName)
    if (nameRes.ambiguous) return { ok: false, error: nameRes.error!, ambiguous: true }
    if (!idRes.match && !nameRes.match) {
      return {
        ok: false,
        error: `Skill "${rawName}" (${rawIdStr}) was not found for this bot.`,
        notIncluded: idRes.notIncluded || nameRes.notIncluded,
        skillSource: idRes.source ?? nameRes.source,
        skillRefId: idRes.refId ?? nameRes.refId,
      }
    }
    if (!idRes.match || !nameRes.match || idRes.match.handle !== nameRes.match.handle) {
      return {
        ok: false,
        ambiguous: true,
        error: `Ambiguous skill lookup: id "${rawIdStr}" and name "${rawName}" do not refer to the same skill.`,
      }
    }
    matched = idRes.match
  } else {
    const token = rawName || rawIdStr
    const res = findByToken(token)
    if (res.ambiguous) return { ok: false, error: res.error!, ambiguous: true }
    if (!res.match) {
      return {
        ok: false,
        error:
          res.error ??
          (rawName ? `Skill "${rawName}" was not found for this bot.` : `Skill #${rawIdStr} was not found for this bot.`),
        notIncluded: res.notIncluded,
        skillSource: res.source,
        skillRefId: res.refId,
      }
    }
    matched = res.match
  }

  if (lookup.touch) {
    const now = lookup.now ?? Date.now()
    touchEffectiveSkills(db, botId, [matched], now)
    matched = { ...matched, lastUsedAt: now }
  }
  return { ok: true, skill: matched }
}

/** Check if a bot-local skill name collides with any currently included library/external skill for `botId` (FR-8). */
export function checkBotLocalSkillNameCollision(
  db: BotsDb,
  botId: string,
  candidateName: string,
): { ok: true } | { ok: false; error: string; conflictingSource: SharedSkillSourceKind; conflictingName: string } {
  const key = normalizeSkillNameKey(candidateName)
  if (!key) return { ok: true }
  const { effective } = resolveEffectiveSkillsForBot(db, botId)
  for (const item of effective) {
    if (item.source === 'local') continue
    if (item.nameKey === key) {
      const label = item.source === 'library' ? 'Skill Library' : `External skill (${item.sourceLabel})`
      return {
        ok: false,
        conflictingSource: item.source,
        conflictingName: item.name,
        error: `Cannot save local skill "${candidateName.trim()}": this bot already includes ${label} skill "${item.name}". Choose a different name, or duplicate/unlink the library skill first.`,
      }
    }
  }
  return { ok: true }
}

/** Format a clear collision error listing affected bots and conflicting skill names (FR-8, FR-14, FR-16). */
export function formatCollisionsError(action: string, skillName: string, collisions: readonly SkillCollisionDetail[]): string {
  const list = collisions
    .map((c) => {
      const src =
        c.conflictingSource === 'local'
          ? 'local skill'
          : c.conflictingSource === 'library'
            ? 'Skill Library skill'
            : 'external skill'
      return `${c.botName} (${src} "${c.conflictingSkillName}")`
    })
    .join(', ')
  return `Cannot ${action} "${skillName}": effective skill name collision in ${collisions.length === 1 ? 'bot' : `${collisions.length} bots`}: ${list}.`
}

/**
 * Validate whether adding/including a shared skill `(skillSource, skillRefId)` with
 * normalized name `nameKey` into `botId` would collide with any other effective skill on `botId`.
 */
export function validateBotInclusionCollision(
  db: BotsDb,
  botId: string,
  skillSource: SharedSkillSourceKind,
  skillRefId: string,
  skillName: string,
): { ok: true } | { ok: false; error: string; collision: SkillCollisionDetail } {
  const nameKey = normalizeSkillNameKey(skillName)
  const bot = db.getBot(botId)
  const botName = bot?.name ?? botId
  const { effective } = resolveEffectiveSkillsForBot(db, botId)
  const targetHandle = formatSkillHandle(skillSource, skillRefId)

  for (const item of effective) {
    if (item.handle === targetHandle) continue
    if (item.nameKey === nameKey) {
      const collision: SkillCollisionDetail = {
        botId,
        botName,
        conflictingSkillName: item.name,
        conflictingSource: item.source,
      }
      return {
        ok: false,
        collision,
        error: formatCollisionsError('include skill', skillName, [collision]),
      }
    }
  }
  return { ok: true }
}

/**
 * Validate enabling `include_in_all_bots` on a managed library or external skill across
 * ALL existing bots (excluding explicit opt-outs for that skill) (FR-14, TR-9).
 */
export function validateIncludeInAllBotsCollisions(
  db: BotsDb,
  skillSource: SharedSkillSourceKind,
  skillRefId: string,
  skillName: string,
): { ok: true; newlyAffectedBotIds: string[]; newlyAffectedBotNames: string[] } | { ok: false; error: string; collisions: SkillCollisionDetail[] } {
  const nameKey = normalizeSkillNameKey(skillName)
  const targetHandle = formatSkillHandle(skillSource, skillRefId)
  const allBots = db.listBots()
  const incRows = db.skillLibrary.listInclusionsForSkill(skillSource, skillRefId)
  const modeByBot = new Map<string, BotSkillInclusionMode>()
  for (const row of incRows) modeByBot.set(row.botId, row.mode)

  const collisions: SkillCollisionDetail[] = []
  const newlyAffectedBotIds: string[] = []
  const newlyAffectedBotNames: string[] = []

  for (const bot of allBots) {
    const mode = modeByBot.get(bot.id) ?? 'inherit'
    if (mode === 'exclude') continue
    if (mode === 'inherit') {
      newlyAffectedBotIds.push(bot.id)
      newlyAffectedBotNames.push(bot.name)
    }
    const { effective } = resolveEffectiveSkillsForBot(db, bot.id)
    for (const item of effective) {
      if (item.handle === targetHandle) continue
      if (item.nameKey === nameKey) {
        collisions.push({
          botId: bot.id,
          botName: bot.name,
          conflictingSkillName: item.name,
          conflictingSource: item.source,
        })
        break
      }
    }
  }

  if (collisions.length > 0) {
    return {
      ok: false,
      collisions,
      error: formatCollisionsError('enable Include in all bots for', skillName, collisions),
    }
  }

  return { ok: true, newlyAffectedBotIds, newlyAffectedBotNames }
}

/**
 * Validate saving/renaming a managed library skill across:
 * - duplicate managed library skill names
 * - all enabled external skills on rename (FR-22)
 * - all bots that will effectively include this skill (taking `nextIncludeInAllBots` into account) (FR-5, FR-8, FR-16)
 */
export function validateManagedLibrarySkillSaveCollisions(
  db: BotsDb,
  input: {
    editingSkillId?: number
    nextName: string
    nextIncludeInAllBots: boolean
    isRename: boolean
  },
): { ok: true; affectedBotIds: string[]; affectedBotNames: string[] } | { ok: false; error: string } {
  const nextKey = normalizeSkillNameKey(input.nextName)
  const existingManaged = db.skillLibrary.getProfileSkillByName(input.nextName)
  if (existingManaged && existingManaged.id !== input.editingSkillId) {
    return { ok: false, error: `A library skill named "${input.nextName}" already exists.` }
  }

  // On rename, block renaming to a name already exposed by an enabled valid external skill (FR-22).
  if (input.isRename) {
    const sourcesById = new Map(db.skillLibrary.listSources().map((s) => [s.id, s]))
    const extSkills = db.skillLibrary.listExternalSkills()
    for (const ext of extSkills) {
      const src = sourcesById.get(ext.sourceId)
      if (!src || !src.enabled || ext.status !== 'valid' || !ext.nameKey) continue
      if (ext.nameKey === nextKey) {
        return {
          ok: false,
          error: `Cannot rename library skill to "${input.nextName}": conflicts with external skill "${ext.name}" in source "${src.label}". Disable that source or choose a different name.`,
        }
      }
    }
  }

  const allBots = db.listBots()
  const incRows =
    input.editingSkillId !== undefined
      ? db.skillLibrary.listInclusionsForSkill('library', String(input.editingSkillId))
      : []
  const modeByBot = new Map<string, BotSkillInclusionMode>()
  for (const row of incRows) modeByBot.set(row.botId, row.mode)

  const selfHandle =
    input.editingSkillId !== undefined ? formatSkillHandle('library', input.editingSkillId) : null
  const collisions: SkillCollisionDetail[] = []
  const affectedBotIds: string[] = []
  const affectedBotNames: string[] = []

  for (const bot of allBots) {
    const mode = modeByBot.get(bot.id) ?? 'inherit'
    const willBeEffective = evaluateEffectiveSkillInclusion(input.nextIncludeInAllBots, mode).effective
    if (!willBeEffective) continue
    affectedBotIds.push(bot.id)
    affectedBotNames.push(bot.name)

    const { effective } = resolveEffectiveSkillsForBot(db, bot.id)
    for (const item of effective) {
      if (selfHandle && item.handle === selfHandle) continue
      if (item.nameKey === nextKey) {
        collisions.push({
          botId: bot.id,
          botName: bot.name,
          conflictingSkillName: item.name,
          conflictingSource: item.source,
        })
        break
      }
    }
  }

  if (collisions.length > 0) {
    const verb = input.isRename ? 'rename library skill to' : 'save library skill'
    return {
      ok: false,
      error: formatCollisionsError(verb, input.nextName, collisions),
    }
  }

  return { ok: true, affectedBotIds, affectedBotNames }
}

/** Compute effective bot counts, opted-out counts, and cross-source conflict badges for Skill Library listings. */
export function buildSkillLibrarySummaries(
  db: BotsDb,
  options: { query?: string; kind?: 'all' | 'managed' | 'external'; sourceId?: string } = {},
): {
  managed: ProfileSkillSummary[]
  external: ExternalSkillSummary[]
  sources: ExternalSkillSourceRecord[]
} {
  const allBots = db.listBots()
  const allManaged = db.skillLibrary.listProfileSkills()
  const allSources = db.skillLibrary.listSources()
  const allExternal = db.skillLibrary.listExternalSkills()
  const allInclusions = db.skillLibrary.listAllInclusions()
  const allAttachments = db.skillLibrary.listAllProfileAttachments()
  const allAmendments = db.skillLibrary.listAllAmendments()

  const amendmentCountBySkillId = new Map<number, number>()
  for (const am of allAmendments) {
    amendmentCountBySkillId.set(am.profileSkillId, (amendmentCountBySkillId.get(am.profileSkillId) ?? 0) + 1)
  }

  const sourceById = new Map<string, ProfileSkillSourceRowRecord>()
  for (const s of allSources) sourceById.set(s.id, s)

  const attachmentsBySkillId = new Map<number, ProfileSkillAttachmentRecord[]>()
  for (const att of allAttachments) {
    const list = attachmentsBySkillId.get(att.skillId) ?? []
    list.push(att)
    attachmentsBySkillId.set(att.skillId, list)
  }

  const inclusionsBySkillKey = new Map<string, Map<string, BotSkillInclusionMode>>()
  for (const inc of allInclusions) {
    const key = `${inc.skillSource}:${inc.skillRefId}`
    let map = inclusionsBySkillKey.get(key)
    if (!map) {
      map = new Map()
      inclusionsBySkillKey.set(key, map)
    }
    map.set(inc.botId, inc.mode)
  }

  // Compute name-key map across managed skills and valid enabled external skills to surface FR-22 conflicts.
  const managedByKey = new Map<string, ProfileSkillRowRecord>()
  for (const m of allManaged) managedByKey.set(m.nameKey, m)

  const enabledValidExternalByKey = new Map<string, ProfileExternalSkillRowRecord[]>()
  for (const ext of allExternal) {
    const src = sourceById.get(ext.sourceId)
    if (!src || !src.enabled || ext.status !== 'valid' || !ext.nameKey) continue
    const list = enabledValidExternalByKey.get(ext.nameKey) ?? []
    list.push(ext)
    enabledValidExternalByKey.set(ext.nameKey, list)
  }

  const countBotStates = (
    skillSource: SharedSkillSourceKind,
    skillRefId: string,
    includeInAllBots: boolean,
    isEligible: boolean,
  ): { effectiveBotCount: number; explicitIncludeCount: number; optedOutBotCount: number } => {
    const modeMap = inclusionsBySkillKey.get(`${skillSource}:${skillRefId}`)
    let effectiveBotCount = 0
    let explicitIncludeCount = 0
    let optedOutBotCount = 0
    for (const bot of allBots) {
      const mode = modeMap?.get(bot.id) ?? 'inherit'
      if (mode === 'include') explicitIncludeCount++
      if (mode === 'exclude') optedOutBotCount++
      if (isEligible && evaluateEffectiveSkillInclusion(includeInAllBots, mode).effective) {
        effectiveBotCount++
      }
    }
    return { effectiveBotCount, explicitIncludeCount, optedOutBotCount }
  }

  const query = options.query?.trim() ?? ''
  const kind = options.kind ?? 'all'

  const filteredManagedRows =
    kind === 'external'
      ? []
      : query
        ? db.skillLibrary.listProfileSkills({ query })
        : allManaged

  const filteredExternalRows =
    kind === 'managed'
      ? []
      : query || options.sourceId
        ? db.skillLibrary.listExternalSkills({
            ...(query ? { query } : {}),
            ...(options.sourceId ? { sourceId: options.sourceId } : {}),
          })
        : allExternal

  const managed: ProfileSkillSummary[] = filteredManagedRows.map((skill) => {
    const atts = attachmentsBySkillId.get(skill.id) ?? []
    const scriptCount = atts.filter((a) => detectSkillScriptRuntime(a.originalName) !== null).length
    const counts = countBotStates('library', String(skill.id), skill.includeInAllBots, true)
    const conflicts: SkillConflictInfo[] = []
    const matchingExternals = enabledValidExternalByKey.get(skill.nameKey) ?? []
    for (const ext of matchingExternals) {
      const src = sourceById.get(ext.sourceId)
      conflicts.push({
        kind: 'external_duplicate',
        message: `Shares name "${skill.name}" with external skill in "${src?.label ?? ext.sourceId}" (${ext.relativePath}).`,
        otherSource: 'external',
        otherId: ext.id,
        otherLabel: src?.label ?? ext.sourceId,
      })
    }
    return {
      source: 'library',
      id: skill.id,
      handle: formatSkillHandle('library', skill.id),
      name: skill.name,
      description: skill.description,
      content: skill.content,
      includeInAllBots: skill.includeInAllBots,
      attachmentCount: atts.length,
      scriptCount,
      ...counts,
      amendmentCount: amendmentCountBySkillId.get(skill.id) ?? 0,
      conflicts,
      createdAt: skill.createdAt,
      updatedAt: skill.updatedAt,
      lastUsedAt: skill.lastUsedAt,
    }
  })

  const external: ExternalSkillSummary[] = filteredExternalRows.map((ext) => {
    const src = sourceById.get(ext.sourceId)
    const sourceEnabled = Boolean(src?.enabled)
    const isEligible = sourceEnabled && ext.status === 'valid'
    const counts = countBotStates('external', ext.id, ext.includeInAllBots, isEligible)
    const conflicts: SkillConflictInfo[] = []
    if (isEligible && ext.nameKey) {
      const managedClash = managedByKey.get(ext.nameKey)
      if (managedClash) {
        conflicts.push({
          kind: 'managed_duplicate',
          message: `Conflicts with managed Skill Library skill "${managedClash.name}".`,
          otherSource: 'library',
          otherId: String(managedClash.id),
          otherLabel: 'Skill Library',
        })
      }
      const otherExternals = (enabledValidExternalByKey.get(ext.nameKey) ?? []).filter((o) => o.id !== ext.id)
      for (const other of otherExternals) {
        const otherSrc = sourceById.get(other.sourceId)
        conflicts.push({
          kind: 'external_duplicate',
          message: `Duplicate external skill name "${ext.name}" also exposed by "${otherSrc?.label ?? other.sourceId}" (${other.relativePath}).`,
          otherSource: 'external',
          otherId: other.id,
          otherLabel: otherSrc?.label ?? other.sourceId,
        })
      }
    }
    return {
      source: 'external',
      id: ext.id,
      handle: formatSkillHandle('external', ext.id),
      sourceId: ext.sourceId,
      sourceLabel: src?.label ?? ext.sourceId,
      sourceEnabled,
      relativePath: ext.relativePath,
      folderPath: ext.folderPath,
      skillMdPath: ext.skillMdPath,
      name: ext.name,
      description: ext.description,
      status: ext.status,
      validationError: ext.validationError,
      fileCount: ext.fileCount,
      scriptCount: ext.scriptCount,
      manifestTruncated: ext.manifestTruncated,
      includeInAllBots: ext.includeInAllBots,
      ...counts,
      conflicts,
      discoveredAt: ext.discoveredAt,
      updatedAt: ext.updatedAt,
      lastSeenAt: ext.lastSeenAt,
    }
  })

  const sources: ExternalSkillSourceRecord[] = allSources.map((src) => {
    const srcSkills = allExternal.filter((e) => e.sourceId === src.id)
    let validCount = 0
    let invalidCount = 0
    let missingCount = 0
    for (const s of srcSkills) {
      if (s.status === 'valid') validCount++
      else if (s.status === 'invalid') invalidCount++
      else missingCount++
    }
    return {
      ...src,
      skillCount: srcSkills.length,
      validCount,
      invalidCount,
      missingCount,
    }
  })

  return { managed, external, sources }
}

/** Build the per-bot `ProfileSkillBotRef[]` list for a managed or external skill detail view. */
export function buildSkillBotRefs(
  db: BotsDb,
  skillSource: SharedSkillSourceKind,
  skillRefId: string,
  includeInAllBots: boolean,
): ProfileSkillBotRef[] {
  const bots = db.listBots()
  const incRows = db.skillLibrary.listInclusionsForSkill(skillSource, skillRefId)
  const modeByBot = new Map<string, BotSkillInclusionMode>()
  for (const row of incRows) modeByBot.set(row.botId, row.mode)
  return bots.map((bot) => {
    const mode = modeByBot.get(bot.id) ?? 'inherit'
    const evalRes = evaluateEffectiveSkillInclusion(includeInAllBots, mode)
    return {
      botId: bot.id,
      botName: bot.name,
      parentBotId: bot.parentBotId,
      mode,
      effective: evalRes.effective,
      includedViaAllBots: evalRes.includedViaAllBots,
    }
  })
}

/** Build the per-bot `ProfileSkillAmendmentDetail[]` list for a managed Skill Library detail view. */
export function buildSkillAmendmentsList(
  db: BotsDb,
  profileSkillId: number,
  includeInAllBots: boolean,
): ProfileSkillAmendmentDetail[] {
  const amendments = db.skillLibrary.listAmendmentsForSkill(profileSkillId)
  if (amendments.length === 0) return []
  const botsById = new Map(db.listBots().map((b) => [b.id, b]))
  const incRows = db.skillLibrary.listInclusionsForSkill('library', String(profileSkillId))
  const modeByBot = new Map<string, BotSkillInclusionMode>()
  for (const row of incRows) modeByBot.set(row.botId, row.mode)

  return amendments.map((am) => {
    const bot = botsById.get(am.botId)
    const mode = modeByBot.get(am.botId) ?? 'inherit'
    const active = evaluateEffectiveSkillInclusion(includeInAllBots, mode).effective
    return {
      botId: am.botId,
      botName: bot?.name ?? am.botId,
      parentBotId: bot?.parentBotId ?? null,
      profileSkillId: am.profileSkillId,
      summary: am.summary,
      content: am.content,
      active,
      createdAt: am.createdAt,
      updatedAt: am.updatedAt,
    }
  })
}

/** Build the per-bot `BotSkillInclusionItem[]` list for a bot's Knowledge panel & inclusion picker (FR-4, FR-15, FR-23). */
export function buildBotSkillInclusionsList(db: BotsDb, botId: string): BotSkillInclusionItem[] {
  const { conflictedExternalById } = resolveEffectiveSkillsForBot(db, botId)
  const inclusions = indexInclusions(db.skillLibrary.listInclusionsForBot(botId))
  const allManaged = db.skillLibrary.listProfileSkills()
  const allSources = db.skillLibrary.listSources()
  const sourceById = new Map(allSources.map((s) => [s.id, s]))
  const allExternal = db.skillLibrary.listExternalSkills()
  const allAttachments = db.skillLibrary.listAllProfileAttachments()
  const amendmentsBySkillId = new Map<number, BotSkillAmendmentRowRecord>()
  for (const am of db.skillLibrary.listAmendmentsForBot(botId)) {
    amendmentsBySkillId.set(am.profileSkillId, am)
  }

  const attsBySkillId = new Map<number, ProfileSkillAttachmentRecord[]>()
  for (const att of allAttachments) {
    const list = attsBySkillId.get(att.skillId) ?? []
    list.push(att)
    attsBySkillId.set(att.skillId, list)
  }

  const items: BotSkillInclusionItem[] = []

  for (const lib of allManaged) {
    const inc = inclusions.get(`library:${lib.id}`)
    const mode: BotSkillInclusionMode = inc?.mode ?? 'inherit'
    const evalRes = evaluateEffectiveSkillInclusion(lib.includeInAllBots, mode)
    const atts = attsBySkillId.get(lib.id) ?? []
    const scriptCount = atts.filter((a) => detectSkillScriptRuntime(a.originalName) !== null).length
    const am = amendmentsBySkillId.get(lib.id) ?? null
    items.push({
      source: 'library',
      id: String(lib.id),
      handle: formatSkillHandle('library', lib.id),
      name: lib.name,
      description: lib.description,
      includeInAllBots: lib.includeInAllBots,
      mode,
      effective: evalRes.effective,
      includedViaAllBots: evalRes.includedViaAllBots,
      conflicted: false,
      conflictReason: null,
      status: 'valid',
      validationError: null,
      attachmentCount: atts.length,
      scriptCount,
      amendment: am
        ? {
            summary: am.summary,
            content: am.content,
            active: evalRes.effective,
            createdAt: am.createdAt,
            updatedAt: am.updatedAt,
          }
        : null,
      updatedAt: lib.updatedAt,
      lastUsedAt: inc?.lastUsedAt ?? null,
    })
  }

  for (const ext of allExternal) {
    const src = sourceById.get(ext.sourceId)
    if (!src || !src.enabled) continue
    const inc = inclusions.get(`external:${ext.id}`)
    const mode: BotSkillInclusionMode = inc?.mode ?? 'inherit'
    const evalRes = evaluateEffectiveSkillInclusion(ext.includeInAllBots, mode)
    const conflictReason = conflictedExternalById.get(ext.id) ?? null
    const effective = ext.status === 'valid' && evalRes.effective && !conflictReason
    items.push({
      source: 'external',
      id: ext.id,
      handle: formatSkillHandle('external', ext.id),
      name: ext.name,
      description: ext.description,
      includeInAllBots: ext.includeInAllBots,
      mode,
      effective,
      includedViaAllBots: evalRes.includedViaAllBots && effective,
      conflicted: Boolean(conflictReason),
      conflictReason,
      status: ext.status,
      validationError: ext.validationError,
      attachmentCount: ext.fileCount,
      scriptCount: ext.scriptCount,
      sourceId: ext.sourceId,
      sourceLabel: src.label,
      relativePath: ext.relativePath,
      updatedAt: ext.updatedAt,
      lastUsedAt: inc?.lastUsedAt ?? null,
    })
  }

  return items.sort((a, b) => {
    if (a.effective !== b.effective) return a.effective ? -1 : 1
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return (a.name ?? a.id).localeCompare(b.name ?? b.id)
  })
}

/** Return the list of bot IDs that currently effectively include a managed or external skill. */
export function listEffectivelyIncludingBotIds(
  db: BotsDb,
  skillSource: SharedSkillSourceKind,
  skillRefId: string,
  includeInAllBots: boolean,
): Array<{ id: string; name: string; via: 'explicit' | 'inherited' }> {
  const bots = db.listBots()
  const incRows = db.skillLibrary.listInclusionsForSkill(skillSource, skillRefId)
  const modeByBot = new Map<string, BotSkillInclusionMode>()
  for (const row of incRows) modeByBot.set(row.botId, row.mode)
  const out: Array<{ id: string; name: string; via: 'explicit' | 'inherited' }> = []
  for (const bot of bots) {
    const mode = modeByBot.get(bot.id) ?? 'inherit'
    const evalRes = evaluateEffectiveSkillInclusion(includeInAllBots, mode)
    if (evalRes.effective) {
      out.push({
        id: bot.id,
        name: bot.name,
        via: evalRes.includedViaAllBots ? 'inherited' : 'explicit',
      })
    }
  }
  return out
}

export interface SkillFingerprintAttachmentEntry {
  /** Attachment ID (local/library) or relative path (external). */
  path?: string | null
  relativePath?: string | null
  originalName?: string | null
  mimeType?: string | null
  sizeBytes?: number | null
  executable?: boolean | null
  runtime?: string | null
  shebang?: string | null
  contentHash?: string | null
}

export interface ComputeSkillFingerprintInput {
  source: SkillSourceKind
  name: string
  description: string
  content: string
  /** Optional raw `SKILL.md` SHA-256 hash for external skills. */
  contentHash?: string | null
  attachments?: readonly SkillFingerprintAttachmentEntry[]
  manifestTruncated?: boolean
  /** Optional per-bot text amendment (included in hashed payload ONLY when present for backward-compatible hashes). */
  amendment?: { summary: string; content: string } | null
}

/**
 * Shared deterministic SHA-256 fingerprint for a skill across local, Skill Library,
 * and external folder sources. Covers skill name, description, instructions/SKILL.md hash,
 * and sorted attachment/script manifest entries (purely in-memory, no disk I/O).
 */
export function computeSkillFingerprint(input: ComputeSkillFingerprintInput): string {
  const normalizedManifest = (input.attachments ?? [])
    .map((entry) => ({
      path: (entry.relativePath ?? entry.path ?? '').trim(),
      originalName: (entry.originalName ?? '').trim(),
      mimeType: (entry.mimeType ?? '').trim().toLowerCase(),
      sizeBytes: typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : 0,
      executable: Boolean(entry.executable),
      runtime: entry.runtime ? String(entry.runtime).trim().toLowerCase() : '',
      shebang: entry.shebang ? String(entry.shebang).trim() : '',
      contentHash: entry.contentHash ? String(entry.contentHash).trim() : '',
    }))
    .sort((a, b) => {
      return (
        a.path.localeCompare(b.path) ||
        a.originalName.localeCompare(b.originalName) ||
        a.mimeType.localeCompare(b.mimeType) ||
        a.sizeBytes - b.sizeBytes ||
        a.runtime.localeCompare(b.runtime) ||
        Number(a.executable) - Number(b.executable) ||
        a.shebang.localeCompare(b.shebang) ||
        a.contentHash.localeCompare(b.contentHash)
      )
    })

  const payloadObj: Record<string, unknown> = {
    v: 1,
    source: input.source,
    name: input.name,
    description: input.description,
    content: input.content,
    contentHash: input.contentHash ?? null,
    manifestTruncated: Boolean(input.manifestTruncated),
    manifest: normalizedManifest,
  }
  if (input.amendment) {
    payloadObj.amendment = {
      summary: input.amendment.summary,
      content: input.amendment.content,
    }
  }
  const payload = JSON.stringify(payloadObj)
  return createHash('sha256').update(payload).digest('hex')
}

export function computeLocalSkillFingerprint(
  skill: Pick<BotKnowledgeItem, 'name' | 'description' | 'content'>,
  attachments: readonly Pick<BotAttachmentRecord, 'id' | 'originalName' | 'mimeType' | 'sizeBytes' | 'contentHash'>[],
): string {
  return computeSkillFingerprint({
    source: 'local',
    name: skill.name ?? '',
    description: skill.description ?? '',
    content: skill.content,
    attachments: attachments.map((att) => ({
      path: att.id,
      originalName: att.originalName,
      mimeType: att.mimeType,
      sizeBytes: att.sizeBytes,
      executable: false,
      runtime: detectSkillScriptRuntime(att.originalName),
      contentHash: att.contentHash ?? null,
    })),
  })
}

export function computeLibrarySkillFingerprint(
  skill: Pick<ProfileSkillRowRecord, 'name' | 'description' | 'content'>,
  attachments: readonly Pick<
    ProfileSkillAttachmentRecord,
    'id' | 'originalName' | 'mimeType' | 'sizeBytes' | 'contentHash'
  >[],
  amendment?: Pick<BotSkillAmendmentRowRecord, 'summary' | 'content'> | null,
): string {
  return computeSkillFingerprint({
    source: 'library',
    name: skill.name,
    description: skill.description,
    content: skill.content,
    attachments: attachments.map((att) => ({
      path: att.id,
      originalName: att.originalName,
      mimeType: att.mimeType,
      sizeBytes: att.sizeBytes,
      executable: false,
      runtime: detectSkillScriptRuntime(att.originalName),
      contentHash: att.contentHash ?? null,
    })),
    ...(amendment ? { amendment: { summary: amendment.summary, content: amendment.content } } : {}),
  })
}

export function computeExternalSkillFingerprint(skill: {
  name: string | null
  description: string | null
  content: string
  contentHash?: string | null
  manifest: readonly ExternalSkillFileEntry[]
  manifestTruncated?: boolean
}): string {
  return computeSkillFingerprint({
    source: 'external',
    name: skill.name ?? '',
    description: skill.description ?? '',
    content: skill.content,
    contentHash: skill.contentHash ?? null,
    manifestTruncated: Boolean(skill.manifestTruncated),
    attachments: skill.manifest.map((entry) => ({
      relativePath: entry.relativePath,
      originalName: path.posix.basename(entry.relativePath),
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
      executable: entry.executable,
      runtime: entry.runtime,
      shebang: entry.shebang ?? null,
    })),
  })
}

/** DB-only fingerprint for an effective skill entry (zero disk I/O). */
export function computeEffectiveSkillFingerprint(
  db: BotsDb,
  botId: string,
  entry: EffectiveSkillEntry,
): string {
  if (entry.source === 'local') {
    const attachments = db.listAttachmentsByKnowledge(botId, entry.localId)
    return computeLocalSkillFingerprint(entry.knowledgeItem, attachments)
  }
  if (entry.source === 'library') {
    const attachments = db.skillLibrary.listProfileAttachments(entry.libraryId)
    return computeLibrarySkillFingerprint(entry.profileSkill, attachments, entry.amendment)
  }
  return computeExternalSkillFingerprint(entry.externalSkill)
}

export interface PendingStaleSkillNotice extends BotStaleSkillNotice {
  /** Fingerprint recorded when the bot originally loaded this skill. */
  loadedHash: string
  /** Current fingerprint for `'updated'` notices; `null` for `'unavailable'` notices. */
  currentHash: string | null
}

/**
 * Strictly DB-only comparison of a bot's persisted `bot_loaded_skills` rows against
 * its current effective/resolvable skills at next-turn dispatch (no disk scans).
 */
export function detectStaleLoadedSkillsForBot(db: BotsDb, botId: string): PendingStaleSkillNotice[] {
  const loadedRows = db.listLoadedSkillsForBot(botId)
  if (loadedRows.length === 0) return []

  const { effective, conflictedExternalById } = resolveEffectiveSkillsForBot(db, botId)
  const effectiveByKey = new Map<string, EffectiveSkillEntry>()
  for (const entry of effective) {
    const ref =
      entry.source === 'local'
        ? String(entry.localId)
        : entry.source === 'library'
          ? String(entry.libraryId)
          : entry.externalId
    effectiveByKey.set(`${entry.source}:${ref}`, entry)
  }

  const pending: PendingStaleSkillNotice[] = []

  for (const row of loadedRows) {
    const key = `${row.source}:${row.skillRef}`
    const handle = formatSkillHandle(row.source, row.skillRef)
    const current = effectiveByKey.get(key)

    if (current) {
      const currentHash = computeEffectiveSkillFingerprint(db, botId, current)
      if (currentHash === row.loadedHash) continue
      if (row.notifiedHash === currentHash) continue
      pending.push({
        kind: 'updated',
        source: row.source,
        skillRef: row.skillRef,
        handle,
        skillNameAtLoad: row.skillNameAtLoad,
        currentName: current.name,
        loadedHash: row.loadedHash,
        currentHash,
      })
      continue
    }

    let reason: StaleSkillUnavailableReason = 'deleted'
    if (row.source === 'local') {
      reason = 'deleted'
    } else if (row.source === 'library') {
      const libId = Number(row.skillRef)
      const exists = Number.isSafeInteger(libId) && libId > 0 && db.skillLibrary.getProfileSkill(libId) !== null
      reason = exists ? 'excluded' : 'deleted'
    } else {
      if (conflictedExternalById.has(row.skillRef)) {
        reason = 'conflicted'
      } else {
        const ext = db.skillLibrary.getExternalSkill(row.skillRef)
        if (!ext) {
          reason = 'deleted'
        } else {
          const src = db.skillLibrary.getSource(ext.sourceId)
          if (!src || !src.enabled) {
            reason = 'excluded'
          } else if (ext.status === 'invalid') {
            reason = 'invalid'
          } else if (ext.status === 'missing') {
            reason = 'missing'
          } else {
            reason = 'excluded'
          }
        }
      }
    }

    pending.push({
      kind: 'unavailable',
      source: row.source,
      skillRef: row.skillRef,
      handle,
      skillNameAtLoad: row.skillNameAtLoad,
      currentName: null,
      reason,
      loadedHash: row.loadedHash,
      currentHash: null,
    })
  }

  return pending.sort((a, b) => {
    const nameDiff = a.skillNameAtLoad.localeCompare(b.skillNameAtLoad)
    if (nameDiff !== 0) return nameDiff
    return a.handle.localeCompare(b.handle)
  })
}

export interface TemplateSkillCollisionCheckResult {
  ok: true
}
export interface TemplateSkillCollisionError {
  ok: false
  code: 'missing_library_skill' | 'skill_name_collision'
  reason: string
}

/**
 * Preflight check for creating a new bot from a template (FR-5, TR-5):
 * verifies every selected managed Skill Library skill exists and that there are
 * zero normalized skill-name collisions across:
 * - template-authored local skills,
 * - selected managed Skill Library skills,
 * - profile `includeInAllBots` managed Skill Library skills, and
 * - profile `includeInAllBots` valid external skills from enabled sources.
 */
export function checkTemplateEffectiveSkillCollisions(
  db: BotsDb,
  localSkills: ReadonlyArray<{ name: string }>,
  librarySkillIds: ReadonlyArray<number>,
): TemplateSkillCollisionCheckResult | TemplateSkillCollisionError {
  const occupied = new Map<string, { source: SkillSourceKind; name: string; id: string }>()

  // 1. Validate selected managed Skill Library skills exist and do not collide.
  const selectedIds = new Set<number>()
  for (const skillId of librarySkillIds) {
    const lib = db.skillLibrary.getProfileSkill(skillId)
    if (!lib) {
      return {
        ok: false,
        code: 'missing_library_skill',
        reason: `Template references Skill Library skill #${skillId}, which no longer exists. Ask the owner to update the template in Preferences › Bot Templates.`,
      }
    }
    selectedIds.add(lib.id)
    const key = lib.nameKey || normalizeSkillNameKey(lib.name)
    const existing = occupied.get(key)
    if (existing) {
      return {
        ok: false,
        code: 'skill_name_collision',
        reason: `Skill name collision: Skill Library skill "${lib.name}" collides with "${existing.name}".`,
      }
    }
    occupied.set(key, { source: 'library', name: lib.name, id: `library:${lib.id}` })
  }

  // 2. Include all profile `includeInAllBots` managed Skill Library skills (deduped against selectedIds).
  for (const lib of db.skillLibrary.listProfileSkills()) {
    if (!lib.includeInAllBots || selectedIds.has(lib.id)) continue
    const key = lib.nameKey || normalizeSkillNameKey(lib.name)
    if (!key) continue
    const existing = occupied.get(key)
    if (existing) {
      return {
        ok: false,
        code: 'skill_name_collision',
        reason: `Skill name collision: profile "Include in all bots" library skill "${lib.name}" collides with selected skill "${existing.name}".`,
      }
    }
    occupied.set(key, { source: 'library', name: lib.name, id: `library:${lib.id}` })
  }

  // 3. Include all enabled, valid `includeInAllBots` external skills.
  const sources = db.skillLibrary.listSources()
  const enabledSourceIds = new Set(sources.filter((s) => s.enabled).map((s) => s.id))
  for (const ext of db.skillLibrary.listExternalSkills()) {
    if (!ext.includeInAllBots || !enabledSourceIds.has(ext.sourceId)) continue
    if (ext.status !== 'valid' || !ext.name || !ext.nameKey) continue
    const existing = occupied.get(ext.nameKey)
    if (existing) {
      return {
        ok: false,
        code: 'skill_name_collision',
        reason: `Skill name collision: profile "Include in all bots" external skill "${ext.name}" collides with ${existing.source === 'library' ? 'Skill Library' : 'external'} skill "${existing.name}".`,
      }
    }
    occupied.set(ext.nameKey, { source: 'external', name: ext.name, id: `external:${ext.id}` })
  }

  // 4. Validate template-authored local skills against each other and all effective shared skills.
  for (const local of localSkills) {
    const trimmed = local.name.trim()
    const key = normalizeSkillNameKey(trimmed)
    const existing = occupied.get(key)
    if (existing) {
      const sourceLabel =
        existing.source === 'local'
          ? 'another template-local skill'
          : existing.source === 'library'
            ? 'profile Skill Library skill'
            : 'profile external skill'
      return {
        ok: false,
        code: 'skill_name_collision',
        reason: `Skill name collision: template-local skill "${trimmed}" collides with ${sourceLabel} "${existing.name}".`,
      }
    }
    occupied.set(key, { source: 'local', name: trimmed, id: `local:${key}` })
  }

  return { ok: true }
}
