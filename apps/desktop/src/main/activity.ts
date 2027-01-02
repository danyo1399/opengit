/**
 * The activity log: what the app did, and what it had git do, as it happened.
 * Kept in memory for as long as the app runs; the oldest first, and no more
 * than a screenful of screensful.
 */
import path from 'node:path'
import type { ActivityEntry, ActivityScope } from '../shared/activity'
import { aiExchangeSummaryToActivityEntry, type BotAiExchangeSummary } from '../shared/botAiExchanges'
import { redact } from './logFile'
import { containsAffinityToken, REDACTED_AFFINITY_ERROR_TEXT, sanitizeNonLazyAffinityError } from './promptCacheAffinity'

/** How many lines are kept of each log. */
const MAX = 1000

const application: ActivityEntry[] = []
const bots: ActivityEntry[] = []
const repositories = new Map<string, ActivityEntry[]>()
let nextId = 1
let extended = false
let broadcaster: ((entry: ActivityEntry) => void) | null = null

/** Connect a listener that forwards newly recorded entries to open windows. */
export function setActivityBroadcaster(fn: ((entry: ActivityEntry) => void) | null): void {
  broadcaster = fn
}

const normalizeRepo = (repoPath?: string | null): string | null => {
  if (typeof repoPath !== 'string' || repoPath === '') return null
  return path.normalize(repoPath)
}

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

/** Whether every git call is logged, or only the operations on a repository. */
export function setExtendedActivityLog(value: boolean): void {
  extended = value
}

export const isExtendedActivityLog = (): boolean => extended

function sanitizeActivityError(raw: string | undefined): string {
  if (!raw) return ''
  return sanitizeNonLazyAffinityError(redact(raw)) ?? ''
}

function sanitizeActivityText(raw: string | undefined): string {
  if (!raw) return ''
  const redacted = redact(raw)
  return containsAffinityToken(redacted) ? REDACTED_AFFINITY_ERROR_TEXT : redacted
}

function push(entry: Omit<ActivityEntry, 'id'>): ActivityEntry {
  if (entry.scope === 'bot') {
    const normalizedRepo = normalizeRepo(entry.repoPath)
    const botId = typeof entry.botId === 'string' && entry.botId.trim() ? entry.botId.trim() : null
    const aiExchangeId =
      typeof entry.aiExchangeId === 'string' && entry.aiExchangeId.trim() ? entry.aiExchangeId.trim() : null
    const line: ActivityEntry = {
      ...entry,
      scope: 'bot',
      repoPath: normalizedRepo,
      ...(botId ? { botId } : {}),
      ...(aiExchangeId ? { aiExchangeId } : {}),
      label: sanitizeActivityText(entry.label),
      detail: sanitizeActivityText(entry.detail),
      error: sanitizeActivityError(entry.error),
      id: nextId++,
    }
    bots.push(line)
    if (bots.length > MAX) bots.splice(0, bots.length - MAX)
    broadcaster?.(line)
    return line
  }
  const normalizedRepo = entry.scope === 'repository' ? normalizeRepo(entry.repoPath) : null
  const scope: ActivityScope = normalizedRepo ? 'repository' : 'application'
  // Repository git activity (commit messages, branch names, file paths) must
  // keep credential redaction without replacing unrelated text that mentions
  // `session_id` / `session-id` with an AI provider error placeholder.
  const line: ActivityEntry = {
    ...entry,
    scope,
    repoPath: normalizedRepo,
    label: scope === 'repository' ? redact(entry.label ?? '') : sanitizeActivityText(entry.label),
    detail: scope === 'repository' ? redact(entry.detail ?? '') : sanitizeActivityText(entry.detail),
    error: scope === 'repository' ? (entry.error ? redact(entry.error) : '') : sanitizeActivityError(entry.error),
    id: nextId++,
  }
  const log = scope === 'application' ? application : repositories.get(normalizedRepo!) ?? []
  log.push(line)
  if (log.length > MAX) log.splice(0, log.length - MAX)
  if (scope === 'repository') repositories.set(normalizedRepo!, log)
  broadcaster?.(line)
  return line
}

/** Record an error from background or system code into the activity log. */
export function recordActivityError(input: {
  scope?: ActivityScope
  repoPath?: string | null
  botId?: string | null
  label: string
  detail?: string
  error: unknown
  durationMs?: number
  at?: number
}): ActivityEntry {
  const normalizedRepo = normalizeRepo(input.repoPath)
  const scope: ActivityScope =
    input.scope === 'bot' ? 'bot' : normalizedRepo ? (input.scope ?? 'repository') : 'application'
  return push({
    scope,
    repoPath: normalizedRepo,
    ...(scope === 'bot' && input.botId ? { botId: input.botId } : {}),
    at: input.at ?? Date.now(),
    label: input.label,
    detail: input.detail ?? '',
    durationMs: input.durationMs ?? 0,
    ok: false,
    error: errorMessageOf(input.error),
  })
}

/** The lines kept of one log, the oldest first. */
export function activityLog(scope: ActivityScope, repoPath?: string): ActivityEntry[] {
  if (scope === 'application') return [...application]
  if (scope === 'bot') {
    const filterBotId = typeof repoPath === 'string' && repoPath.trim() ? repoPath.trim() : null
    return filterBotId ? bots.filter((entry) => entry.botId === filterBotId) : [...bots]
  }
  const normalizedRepo = normalizeRepo(repoPath)
  return normalizedRepo ? [...(repositories.get(normalizedRepo) ?? [])] : []
}

/** Repository paths that currently have recorded entries in the activity log. */
export function activityRepositories(): string[] {
  return [...repositories.keys()]
}

export function clearActivity(scope: ActivityScope, repoPath?: string): void {
  if (scope === 'application') {
    application.splice(0)
    return
  }
  if (scope === 'bot') {
    const filterBotId = typeof repoPath === 'string' && repoPath.trim() ? repoPath.trim() : null
    if (!filterBotId) {
      bots.splice(0)
      return
    }
    for (let i = bots.length - 1; i >= 0; i--) {
      if (bots[i]?.botId === filterBotId) bots.splice(i, 1)
    }
    return
  }
  const normalizedRepo = normalizeRepo(repoPath)
  if (normalizedRepo) repositories.delete(normalizedRepo)
}

/** Deterministic negative synthetic id for a hydrated persisted exchange summary (never collides with live positive ids). */
function syntheticHydratedEntryId(exchangeId: string): number {
  let hash = 2166136261
  for (let i = 0; i < exchangeId.length; i++) {
    hash ^= exchangeId.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return -((hash >>> 0) % 2_000_000_000) - 1
}

/**
 * Merge live in-memory bot activity entries with persisted `bot_ai_exchanges`
 * summaries, deduplicating by `aiExchangeId` (live entry wins) and returning
 * oldest-first chronological order bounded to `MAX`.
 */
export function hydrateBotActivityEntries(
  liveEntries: readonly ActivityEntry[],
  persistedSummaries: readonly BotAiExchangeSummary[],
): ActivityEntry[] {
  if (persistedSummaries.length === 0) return [...liveEntries]
  const liveExchangeIds = new Set<string>()
  for (const entry of liveEntries) {
    if (entry.aiExchangeId) liveExchangeIds.add(entry.aiExchangeId)
  }
  const seenHydratedIds = new Set<string>()
  const hydrated: ActivityEntry[] = []
  for (const summary of persistedSummaries) {
    if (!summary.id || liveExchangeIds.has(summary.id) || seenHydratedIds.has(summary.id)) continue
    seenHydratedIds.add(summary.id)
    const entry = aiExchangeSummaryToActivityEntry(summary, syntheticHydratedEntryId(summary.id))
    hydrated.push({
      ...entry,
      label: sanitizeActivityText(entry.label),
      detail: sanitizeActivityText(entry.detail),
      error: sanitizeActivityError(entry.error),
    })
  }
  if (hydrated.length === 0) return [...liveEntries]
  return [...hydrated, ...liveEntries]
    .sort((a, b) => a.at - b.at || a.id - b.id)
    .slice(-MAX)
}

export { push as recordActivity }
