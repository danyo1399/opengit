/**
 * Profile-scoped main-process persistence for repository pinned refs and
 * pinned worktrees (`<profileDataDir>/repo-pins.json`).
 *
 * Shared source of truth for open renderer windows, headless bots, and
 * repository metadata tools. Writes are serialized and atomic (temp + rename).
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  mergeRepoPinsData,
  normalizePinnedRefsList,
  normalizePinnedWorktreesList,
  normalizeRepoPinKey,
  normalizeRepoPinsData,
  repoPinsEqual,
  type RepoPinsChangedPayload,
  type RepoPinsStoreData,
} from '../shared/repoPins'
import { recordActivityError } from './activity'
import { logger } from './log'

const log = logger('repo-pins')
const REPO_PINS_FILE = 'repo-pins.json'

export interface RepoPinsStore {
  getAll(): Promise<RepoPinsStoreData>
  getPinnedRefs(repoKey: string): Promise<string[]>
  setPinnedRefs(repoKey: string, refs: readonly string[]): Promise<string[]>
  getPinnedWorktrees(repoKey: string): Promise<string[]>
  setPinnedWorktrees(repoKey: string, worktrees: readonly string[]): Promise<string[]>
  migrate(incoming: Partial<RepoPinsStoreData>): Promise<RepoPinsStoreData>
}

export interface CreateRepoPinsStoreOptions {
  /** Active profile data directory holding `repo-pins.json`. */
  dataDir: () => string
  /** Broadcast callback invoked whenever persisted pin state changes. */
  onChanged?: (payload: RepoPinsChangedPayload) => void
}

function clonePins(data: RepoPinsStoreData): RepoPinsStoreData {
  const cloneMap = (map: Record<string, string[]>): Record<string, string[]> => {
    const out: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(map)) out[k] = [...v]
    return out
  }
  return {
    refs: cloneMap(data.refs),
    worktrees: cloneMap(data.worktrees),
  }
}

export function createRepoPinsStore(options: CreateRepoPinsStoreOptions): RepoPinsStore {
  let cachedDir: string | null = null
  let cache: RepoPinsStoreData | null = null
  let queue: Promise<void> = Promise.resolve()

  const filePath = (): string => path.join(options.dataDir(), REPO_PINS_FILE)

  const readFromDisk = async (): Promise<RepoPinsStoreData> => {
    const dir = options.dataDir()
    if (cache && cachedDir === dir) return cache
    const target = path.join(dir, REPO_PINS_FILE)
    try {
      const raw = JSON.parse(await fs.readFile(target, 'utf8')) as unknown
      cache = normalizeRepoPinsData(raw)
      cachedDir = dir
      return cache
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.error('repo pins file unreadable; using empty pins', { file: target, error })
        recordActivityError({ label: REPO_PINS_FILE, error })
      }
      cache = { refs: {}, worktrees: {} }
      cachedDir = dir
      return cache
    }
  }

  const writeToDisk = async (next: RepoPinsStoreData): Promise<void> => {
    const dir = options.dataDir()
    const target = path.join(dir, REPO_PINS_FILE)
    const temp = path.join(dir, `${REPO_PINS_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await fs.rename(temp, target)
    cache = next
    cachedDir = dir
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
    async getAll(): Promise<RepoPinsStoreData> {
      // Wait for any queued write so callers always observe their own prior mutations.
      await queue
      return clonePins(await readFromDisk())
    },

    async getPinnedRefs(repoKey: string): Promise<string[]> {
      await queue
      const key = normalizeRepoPinKey(repoKey)
      if (!key) return []
      const data = await readFromDisk()
      return [...(data.refs[key] ?? [])]
    },

    setPinnedRefs(repoKey: string, refs: readonly string[]): Promise<string[]> {
      return enqueue(async () => {
        const key = normalizeRepoPinKey(repoKey)
        const normalized = normalizePinnedRefsList(refs)
        if (!key) return normalized
        const current = await readFromDisk()
        const nextRefs = { ...current.refs }
        if (normalized.length === 0) delete nextRefs[key]
        else nextRefs[key] = normalized
        const next: RepoPinsStoreData = { refs: nextRefs, worktrees: current.worktrees }
        if (!repoPinsEqual(current, next)) {
          await writeToDisk(next)
          options.onChanged?.({ kind: 'refs', repoKey: key, pins: clonePins(next) })
        }
        return [...normalized]
      })
    },

    async getPinnedWorktrees(repoKey: string): Promise<string[]> {
      await queue
      const key = normalizeRepoPinKey(repoKey)
      if (!key) return []
      const data = await readFromDisk()
      return [...(data.worktrees[key] ?? [])]
    },

    setPinnedWorktrees(repoKey: string, worktrees: readonly string[]): Promise<string[]> {
      return enqueue(async () => {
        const key = normalizeRepoPinKey(repoKey)
        const normalized = normalizePinnedWorktreesList(worktrees)
        if (!key) return normalized
        const current = await readFromDisk()
        const nextWorktrees = { ...current.worktrees }
        if (normalized.length === 0) delete nextWorktrees[key]
        else nextWorktrees[key] = normalized
        const next: RepoPinsStoreData = { refs: current.refs, worktrees: nextWorktrees }
        if (!repoPinsEqual(current, next)) {
          await writeToDisk(next)
          options.onChanged?.({ kind: 'worktrees', repoKey: key, pins: clonePins(next) })
        }
        return [...normalized]
      })
    },

    migrate(incoming: Partial<RepoPinsStoreData>): Promise<RepoPinsStoreData> {
      return enqueue(async () => {
        const current = await readFromDisk()
        const merged = mergeRepoPinsData(current, incoming)
        if (!repoPinsEqual(current, merged)) {
          await writeToDisk(merged)
          log.info('migrated legacy repository pins into main store', {
            file: filePath(),
            refRepos: Object.keys(merged.refs).length,
            worktreeRepos: Object.keys(merged.worktrees).length,
          })
          options.onChanged?.({ kind: 'all', pins: clonePins(merged) })
        }
        return clonePins(merged)
      })
    },
  }
}
