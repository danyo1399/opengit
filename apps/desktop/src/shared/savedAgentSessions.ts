import { AGENTS } from './agents'
import type { SavedAgentSession } from './types'

const KNOWN_AGENTS = new Map(AGENTS.map((agent) => [agent.id, agent]))

function cleanPath(file: string): string {
  return file.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

export function sameSessionPath(a: string, b: string): boolean {
  return cleanPath(a) === cleanPath(b)
}

/** Unique identity of a resumable agent session: where it ran, which agent, and that agent's own session id. */
export function savedSessionKey(cwd: string, agentId: string, sessionId: string): string {
  return `${cleanPath(cwd)}\0${agentId}\0${sessionId}`
}

function normalizeOptionalId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Parse saved agent sessions read from disk.
 * Drops malformed entries and unknown agents, preserves optional `cliAgentId`,
 * deduplicates by `cliAgentId` (newer `savedAt` wins), and retains legacy
 * `(cwd, agentId, sessionId)` deduplication for entries lacking `cliAgentId`.
 */
export function parseSavedAgentSessions(value: unknown): SavedAgentSession[] {
  if (!Array.isArray(value)) return []
  const parsed: SavedAgentSession[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
    const cliAgentId = normalizeOptionalId(raw.cliAgentId)
    const repoPath = typeof raw.repoPath === 'string' && raw.repoPath.trim() ? raw.repoPath.trim() : ''
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : ''
    const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : ''
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
    const known = KNOWN_AGENTS.get(agentId)
    if (!id || !repoPath || !cwd || !known || !sessionId) continue
    const agentName = typeof raw.agentName === 'string' && raw.agentName.trim() ? raw.agentName.trim() : known.name
    const task = typeof raw.task === 'string' ? raw.task : ''
    const sessionName = typeof raw.sessionName === 'string' && raw.sessionName.trim() ? raw.sessionName.trim() : undefined
    const savedAt = typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt) ? raw.savedAt : 0
    const entry: SavedAgentSession = {
      id,
      ...(cliAgentId ? { cliAgentId } : {}),
      repoPath,
      cwd,
      agentId,
      agentName,
      sessionId,
      task,
      ...(sessionName ? { sessionName } : {}),
      savedAt,
    }
    const tupleKey = savedSessionKey(cwd, agentId, sessionId)
    if (cliAgentId) {
      const sameAgentIdx = parsed.findIndex((existing) => existing.cliAgentId === cliAgentId)
      if (sameAgentIdx >= 0) {
        if (entry.savedAt > parsed[sameAgentIdx].savedAt) {
          const tupleIdx = parsed.findIndex(
            (other, idx) => idx !== sameAgentIdx && savedSessionKey(other.cwd, other.agentId, other.sessionId) === tupleKey,
          )
          parsed[sameAgentIdx] = entry
          if (tupleIdx >= 0) parsed.splice(tupleIdx, 1)
        }
        continue
      }
    }
    const sameTupleIdx = parsed.findIndex(
      (existing) => savedSessionKey(existing.cwd, existing.agentId, existing.sessionId) === tupleKey,
    )
    if (sameTupleIdx >= 0) {
      if (!parsed[sameTupleIdx].cliAgentId && entry.cliAgentId) {
        parsed[sameTupleIdx] = entry
      }
      continue
    }
    parsed.push(entry)
  }
  return parsed
}

function isValidSavedSession(entry: SavedAgentSession): boolean {
  return Boolean(KNOWN_AGENTS.has(entry.agentId) && entry.sessionId.trim() && entry.cwd.trim() && entry.id.trim())
}

function normalizeEntry(entry: SavedAgentSession): SavedAgentSession {
  const cliAgentId = normalizeOptionalId(entry.cliAgentId)
  if (cliAgentId === entry.cliAgentId) return entry
  const { cliAgentId: _prev, ...rest } = entry
  return cliAgentId ? { ...rest, cliAgentId } : rest
}

/**
 * Combine un-resumed paused sessions with currently running resumable sessions for persistence on disk.
 * Live sessions supersede paused entries matching by `cliAgentId`, terminal `id`, or `(cwd, agentId, sessionId)`.
 * Duplicate `cliAgentId` entries resolve by newer `savedAt`, and duplicate live terminal `id` entries replace
 * prior entries so a live tab whose `sessionId` changes never leaves a ghost paused row on disk.
 */
export function mergeSavedAgentSessions(paused: readonly SavedAgentSession[], live: readonly SavedAgentSession[]): SavedAgentSession[] {
  const dedupedLive: SavedAgentSession[] = []
  for (const rawEntry of live) {
    if (!isValidSavedSession(rawEntry)) continue
    const entry = normalizeEntry(rawEntry)
    const tupleKey = savedSessionKey(entry.cwd, entry.agentId, entry.sessionId)
    if (entry.cliAgentId) {
      const sameAgentIdx = dedupedLive.findIndex((existing) => existing.cliAgentId === entry.cliAgentId)
      if (sameAgentIdx >= 0) {
        if (entry.savedAt >= dedupedLive[sameAgentIdx].savedAt) {
          const idIdx = dedupedLive.findIndex((other, idx) => idx !== sameAgentIdx && other.id === entry.id)
          const tupleIdx = dedupedLive.findIndex(
            (other, idx) => idx !== sameAgentIdx && idx !== idIdx && savedSessionKey(other.cwd, other.agentId, other.sessionId) === tupleKey,
          )
          dedupedLive[sameAgentIdx] = entry
          for (const dropIdx of [idIdx, tupleIdx].filter((idx) => idx >= 0).sort((a, b) => b - a)) {
            dedupedLive.splice(dropIdx, 1)
          }
        }
        continue
      }
    }
    const sameIdIdx = dedupedLive.findIndex((existing) => existing.id === entry.id)
    if (sameIdIdx >= 0) {
      if (entry.savedAt >= dedupedLive[sameIdIdx].savedAt) {
        const tupleIdx = dedupedLive.findIndex(
          (other, idx) => idx !== sameIdIdx && savedSessionKey(other.cwd, other.agentId, other.sessionId) === tupleKey,
        )
        dedupedLive[sameIdIdx] = entry
        if (tupleIdx >= 0) dedupedLive.splice(tupleIdx, 1)
      }
      continue
    }
    const sameTupleIdx = dedupedLive.findIndex(
      (existing) => savedSessionKey(existing.cwd, existing.agentId, existing.sessionId) === tupleKey,
    )
    if (sameTupleIdx >= 0) {
      if ((!dedupedLive[sameTupleIdx].cliAgentId && entry.cliAgentId) || entry.savedAt > dedupedLive[sameTupleIdx].savedAt) {
        dedupedLive[sameTupleIdx] = entry
      }
      continue
    }
    dedupedLive.push(entry)
  }

  const liveCliAgentIds = new Set(dedupedLive.map((item) => item.cliAgentId).filter((id): id is string => Boolean(id)))
  const liveTerminalIds = new Set(dedupedLive.map((item) => item.id))
  const liveTupleKeys = new Set(dedupedLive.map((item) => savedSessionKey(item.cwd, item.agentId, item.sessionId)))

  const keptPaused: SavedAgentSession[] = []
  for (const rawEntry of paused) {
    if (!isValidSavedSession(rawEntry)) continue
    const entry = normalizeEntry(rawEntry)
    const tupleKey = savedSessionKey(entry.cwd, entry.agentId, entry.sessionId)
    if (
      (entry.cliAgentId && liveCliAgentIds.has(entry.cliAgentId)) ||
      liveTerminalIds.has(entry.id) ||
      liveTupleKeys.has(tupleKey)
    ) {
      continue
    }
    if (entry.cliAgentId) {
      const sameAgentIdx = keptPaused.findIndex((existing) => existing.cliAgentId === entry.cliAgentId)
      if (sameAgentIdx >= 0) {
        if (entry.savedAt > keptPaused[sameAgentIdx].savedAt) {
          const tupleIdx = keptPaused.findIndex(
            (other, idx) => idx !== sameAgentIdx && savedSessionKey(other.cwd, other.agentId, other.sessionId) === tupleKey,
          )
          keptPaused[sameAgentIdx] = entry
          if (tupleIdx >= 0) keptPaused.splice(tupleIdx, 1)
        }
        continue
      }
    }
    const sameTupleIdx = keptPaused.findIndex(
      (existing) => savedSessionKey(existing.cwd, existing.agentId, existing.sessionId) === tupleKey,
    )
    if (sameTupleIdx >= 0) {
      if (!keptPaused[sameTupleIdx].cliAgentId && entry.cliAgentId) {
        keptPaused[sameTupleIdx] = entry
      }
      continue
    }
    keptPaused.push(entry)
  }

  return [...keptPaused, ...dedupedLive]
}

/**
 * Determine whether a saved paused session corresponds to a currently live terminal tab.
 * Matches canonically by `cliAgentId` (when both present) or terminal `id` (`tab.id === saved.id`),
 * falling back to `(agentId, sessionId)` for legacy entries lacking `cliAgentId`.
 */
export function isSavedSessionLiveInTab(
  saved: Pick<SavedAgentSession, 'id' | 'cliAgentId' | 'agentId' | 'sessionId'>,
  tab: { id: string; agent?: { id?: string; cliAgentId?: string; sessionId?: string } },
): boolean {
  const savedAgentId = normalizeOptionalId(saved.cliAgentId)
  const tabCliAgentId = normalizeOptionalId(tab.agent?.cliAgentId)
  if (savedAgentId && tabCliAgentId && savedAgentId === tabCliAgentId) return true
  if (tab.id && saved.id && tab.id === saved.id) return true
  return Boolean(tab.agent?.id === saved.agentId && tab.agent?.sessionId === saved.sessionId)
}

export interface RepoStoreDescriptor<T> {
  path: string
  commonDir?: string
  isLinkedWorktree?: boolean
  store: T
}

/**
 * Pick the best surviving repository store in the same Git repository to host a
 * foreign-cwd terminal when its current host store is being forgotten.
 */
export function pickSurvivingRepoStore<T>(
  candidates: readonly RepoStoreDescriptor<T>[],
  options: { effectiveCwd: string; sourceCommonDir?: string; activeRepoPath?: string | null },
): T | undefined {
  const sameRepo = options.sourceCommonDir
    ? candidates.filter((candidate) => Boolean(candidate.commonDir && sameSessionPath(candidate.commonDir, options.sourceCommonDir!)))
    : []
  const exact = (sameRepo.length > 0 ? sameRepo : candidates).find((candidate) => sameSessionPath(candidate.path, options.effectiveCwd))
  if (exact) return exact.store
  if (sameRepo.length === 0) return undefined
  if (options.activeRepoPath) {
    const active = sameRepo.find((candidate) => sameSessionPath(candidate.path, options.activeRepoPath!))
    if (active) return active.store
  }
  const main = sameRepo.find((candidate) => candidate.isLinkedWorktree === false)
  if (main) return main.store
  return sameRepo[0]?.store
}
