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

/**
 * Parse saved agent sessions read from disk.
 * Drops malformed entries, unknown agents, and duplicates of the same `(cwd, agentId, sessionId)`.
 */
export function parseSavedAgentSessions(value: unknown): SavedAgentSession[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const parsed: SavedAgentSession[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
    const repoPath = typeof raw.repoPath === 'string' && raw.repoPath.trim() ? raw.repoPath.trim() : ''
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : ''
    const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : ''
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
    const known = KNOWN_AGENTS.get(agentId)
    if (!id || !repoPath || !cwd || !known || !sessionId) continue
    const key = savedSessionKey(cwd, agentId, sessionId)
    if (seen.has(key)) continue
    seen.add(key)
    const agentName = typeof raw.agentName === 'string' && raw.agentName.trim() ? raw.agentName.trim() : known.name
    const task = typeof raw.task === 'string' ? raw.task : ''
    const sessionName = typeof raw.sessionName === 'string' && raw.sessionName.trim() ? raw.sessionName.trim() : undefined
    const savedAt = typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt) ? raw.savedAt : 0
    parsed.push({ id, repoPath, cwd, agentId, agentName, sessionId, task, ...(sessionName ? { sessionName } : {}), savedAt })
  }
  return parsed
}

/**
 * Combine un-resumed paused sessions with currently running resumable sessions for persistence on disk.
 * Live sessions take precedence when both share the same `(cwd, agentId, sessionId)`.
 */
export function mergeSavedAgentSessions(paused: readonly SavedAgentSession[], live: readonly SavedAgentSession[]): SavedAgentSession[] {
  const seen = new Set<string>()
  const merged: SavedAgentSession[] = []
  const push = (entry: SavedAgentSession) => {
    if (!KNOWN_AGENTS.has(entry.agentId) || !entry.sessionId.trim() || !entry.cwd.trim()) return
    const key = savedSessionKey(entry.cwd, entry.agentId, entry.sessionId)
    if (seen.has(key)) return
    seen.add(key)
    merged.push(entry)
  }
  for (const entry of paused) {
    const key = savedSessionKey(entry.cwd, entry.agentId, entry.sessionId)
    // Prefer the live copy if this paused session is already active in a terminal.
    if (live.some((item) => savedSessionKey(item.cwd, item.agentId, item.sessionId) === key)) continue
    push(entry)
  }
  for (const entry of live) push(entry)
  return merged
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
