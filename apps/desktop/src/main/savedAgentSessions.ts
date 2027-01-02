/**
 * Profile-scoped main-process persistence for saved/paused CLI agent sessions
 * (`<profileDataDir>/saved-agent-sessions.json`).
 *
 * Shared source of truth for desktop renderer windows, headless bot-launched
 * CLI agents, resume flows, and worktree removal cleanup. Writes are serialized
 * and atomic (temp file + rename).
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  mergeSavedAgentSessions,
  parseSavedAgentSessions,
  sameSessionPath,
  savedSessionKey,
} from '../shared/savedAgentSessions'
import type { SavedAgentSession } from '../shared/types'
import { recordActivityError } from './activity'
import { logger } from './log'

const log = logger('saved-agent-sessions')
const SAVED_AGENT_SESSIONS_FILE = 'saved-agent-sessions.json'

function normalizePathPrefix(target: string): string {
  const cleaned = target.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned
}

function isSameOrSubpathPath(candidate: string, parent: string): boolean {
  const a = normalizePathPrefix(candidate)
  const b = normalizePathPrefix(parent)
  if (a === b) return true
  const prefix = b === '/' ? '/' : `${b}/`
  return a.startsWith(prefix)
}

export interface SavedAgentSessionsStore {
  /** List persisted saved sessions whose working directory still exists on disk. */
  list(): Promise<SavedAgentSession[]>
  /** Replace the full saved sessions list (used by renderer sync) and broadcast when changed. */
  setAll(sessions: readonly SavedAgentSession[]): Promise<SavedAgentSession[]>
  /** Upsert one resumable session entry (e.g. on main-process exit/close) and broadcast when changed. */
  upsert(session: SavedAgentSession): Promise<SavedAgentSession[]>
  /** Remove a saved session matching `(cwd, agentId, sessionId)` (e.g. when resumed). */
  removeByIdentity(cwd: string, agentId: string, sessionId: string): Promise<SavedAgentSession[]>
  /** Remove any saved session(s) matching `cliAgentId` (e.g. on explicit close or resume, even if `sessionId` drifted). */
  removeByCliAgentId(cliAgentId: string): Promise<SavedAgentSession[]>
  /** Atomically remove any saved session(s) matching `cliAgentId` and/or any provided `(cwd, agentId, sessionId)` identities in one write + broadcast. */
  removeMatching(criteria: {
    cliAgentId?: string
    identities?: ReadonlyArray<{ cwd: string; agentId: string; sessionId: string }>
  }): Promise<SavedAgentSession[]>
  /** Remove all saved sessions whose `cwd` is `targetCwd` or inside `targetCwd` (e.g. on worktree removal). */
  removeForCwd(targetCwd: string): Promise<{ removed: number; sessions: SavedAgentSession[] }>
}

export interface CreateSavedAgentSessionsStoreOptions {
  /** Active profile data directory holding `saved-agent-sessions.json`. */
  dataDir: () => string
  /** Optional broadcast callback fired whenever the persisted list changes. */
  onChanged?: (sessions: SavedAgentSession[]) => void
}

export function createSavedAgentSessionsStore(
  options: CreateSavedAgentSessionsStoreOptions,
): SavedAgentSessionsStore {
  let queue: Promise<void> = Promise.resolve()

  const readRaw = async (): Promise<SavedAgentSession[]> => {
    const target = path.join(options.dataDir(), SAVED_AGENT_SESSIONS_FILE)
    try {
      const parsed = JSON.parse(await fs.readFile(target, 'utf8')) as unknown
      return parseSavedAgentSessions(parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.error('saved agent sessions file unreadable; using empty list', { file: target, error })
        recordActivityError({ label: SAVED_AGENT_SESSIONS_FILE, error })
      }
      return []
    }
  }

  const writeRaw = async (sessions: readonly SavedAgentSession[]): Promise<SavedAgentSession[]> => {
    const normalized = parseSavedAgentSessions(sessions)
    const dir = options.dataDir()
    const target = path.join(dir, SAVED_AGENT_SESSIONS_FILE)
    const temp = path.join(
      dir,
      `${SAVED_AGENT_SESSIONS_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
    )
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(temp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
    await fs.rename(temp, target)
    return normalized
  }

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  return {
    async list(): Promise<SavedAgentSession[]> {
      await queue
      const saved = await readRaw()
      const kept: SavedAgentSession[] = []
      for (const session of saved) {
        const isDir = await fs
          .stat(session.cwd)
          .then((stat) => stat.isDirectory())
          .catch(() => false)
        if (isDir) kept.push(session)
      }
      return kept
    },

    setAll(sessions: readonly SavedAgentSession[]): Promise<SavedAgentSession[]> {
      return enqueue(async () => {
        const before = await readRaw()
        const normalized = parseSavedAgentSessions(sessions)
        if (JSON.stringify(before) === JSON.stringify(normalized)) return normalized
        const saved = await writeRaw(normalized)
        options.onChanged?.(saved)
        return saved
      })
    },

    upsert(session: SavedAgentSession): Promise<SavedAgentSession[]> {
      return enqueue(async () => {
        const current = await readRaw()
        const next = mergeSavedAgentSessions(current, [session])
        if (JSON.stringify(current) === JSON.stringify(next)) return current
        const saved = await writeRaw(next)
        options.onChanged?.(saved)
        return saved
      })
    },

    removeByIdentity(cwd: string, agentId: string, sessionId: string): Promise<SavedAgentSession[]> {
      return enqueue(async () => {
        const current = await readRaw()
        const targetKey = savedSessionKey(cwd, agentId, sessionId)
        const next = current.filter((item) => savedSessionKey(item.cwd, item.agentId, item.sessionId) !== targetKey)
        if (next.length === current.length) return current
        const saved = await writeRaw(next)
        options.onChanged?.(saved)
        return saved
      })
    },

    removeByCliAgentId(cliAgentId: string): Promise<SavedAgentSession[]> {
      const trimmed = typeof cliAgentId === 'string' ? cliAgentId.trim() : ''
      return enqueue(async () => {
        const current = await readRaw()
        if (!trimmed) return current
        const next = current.filter((item) => item.cliAgentId !== trimmed)
        if (next.length === current.length) return current
        const saved = await writeRaw(next)
        options.onChanged?.(saved)
        return saved
      })
    },

    removeMatching(criteria: {
      cliAgentId?: string
      identities?: ReadonlyArray<{ cwd: string; agentId: string; sessionId: string }>
    }): Promise<SavedAgentSession[]> {
      const trimmedId = typeof criteria.cliAgentId === 'string' ? criteria.cliAgentId.trim() : ''
      const identityKeys = new Set<string>()
      for (const identity of criteria.identities ?? []) {
        if (!identity.cwd?.trim() || !identity.agentId?.trim() || !identity.sessionId?.trim()) continue
        identityKeys.add(savedSessionKey(identity.cwd, identity.agentId, identity.sessionId.trim()))
      }
      return enqueue(async () => {
        const current = await readRaw()
        if (!trimmedId && identityKeys.size === 0) return current
        const next = current.filter((item) => {
          if (trimmedId && item.cliAgentId === trimmedId) return false
          if (identityKeys.size > 0 && identityKeys.has(savedSessionKey(item.cwd, item.agentId, item.sessionId))) {
            return false
          }
          return true
        })
        if (next.length === current.length) return current
        const saved = await writeRaw(next)
        options.onChanged?.(saved)
        return saved
      })
    },

    removeForCwd(targetCwd: string): Promise<{ removed: number; sessions: SavedAgentSession[] }> {
      return enqueue(async () => {
        const current = await readRaw()
        const next = current.filter(
          (item) => !sameSessionPath(item.cwd, targetCwd) && !isSameOrSubpathPath(item.cwd, targetCwd),
        )
        const removed = current.length - next.length
        if (removed === 0) return { removed: 0, sessions: current }
        const saved = await writeRaw(next)
        options.onChanged?.(saved)
        return { removed, sessions: saved }
      })
    },
  }
}
