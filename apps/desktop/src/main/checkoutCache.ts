/**
 * Main-process shared cache and in-flight scan deduplicator for checkout
 * summaries, keyed by canonical repository identity (typically `commonDir`) and
 * the active ignored-artifact patterns key. Kept free of Electron imports so it
 * can be exercised directly in Node unit tests.
 */
import path from 'node:path'
import type { CheckoutSummary } from '../shared/types'

export const DEFAULT_CHECKOUT_CACHE_TTL_MS = 1_500

export function normalizeCheckoutCacheKey(key: string): string {
  return path.normalize(key).replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

export interface CheckoutCacheOptions {
  ttlMs?: number
  now?: () => number
  onUpdated?: (commonDir: string, checkouts: CheckoutSummary[]) => void
}

interface InFlightScan {
  generation: number
  patternsKey: string
  promise: Promise<CheckoutSummary[]>
}

interface CacheEntry {
  generation: number
  value?: CheckoutSummary[]
  patternsKey?: string
  completedAt?: number
  inFlight?: InFlightScan
}

export class CheckoutCache {
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly onUpdated?: (commonDir: string, checkouts: CheckoutSummary[]) => void
  private readonly entries = new Map<string, CacheEntry>()

  constructor(options: CheckoutCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_CHECKOUT_CACHE_TTL_MS
    this.now = options.now ?? (() => Date.now())
    this.onUpdated = options.onUpdated
  }

  private getOrCreateEntry(normalizedKey: string): CacheEntry {
    let entry = this.entries.get(normalizedKey)
    if (!entry) {
      entry = { generation: 0 }
      this.entries.set(normalizedKey, entry)
    }
    return entry
  }

  async getOrScan(
    rawKey: string,
    patternsKey: string,
    scan: () => Promise<CheckoutSummary[]>,
    options: { force?: boolean } = {},
  ): Promise<CheckoutSummary[]> {
    const normalizedKey = normalizeCheckoutCacheKey(rawKey)
    const entry = this.getOrCreateEntry(normalizedKey)

    while (true) {
      if (
        !options.force &&
        this.ttlMs > 0 &&
        entry.value !== undefined &&
        entry.patternsKey === patternsKey &&
        entry.completedAt !== undefined &&
        this.now() - entry.completedAt < this.ttlMs
      ) {
        return entry.value
      }

      const active = entry.inFlight
      if (active) {
        if (active.generation === entry.generation && active.patternsKey === patternsKey) {
          return active.promise
        }
        await active.promise.catch(() => undefined)
        continue
      }

      const startGen = entry.generation
      let raw: Promise<CheckoutSummary[]>
      try {
        raw = Promise.resolve(scan())
      } catch (error) {
        raw = Promise.reject(error)
      }
      const promise = raw.then(
        (result) => {
          if (entry.inFlight?.promise === promise) entry.inFlight = undefined
          if (entry.generation === startGen) {
            entry.value = result
            entry.patternsKey = patternsKey
            entry.completedAt = this.now()
            this.onUpdated?.(rawKey, result)
          }
          return result
        },
        (error) => {
          if (entry.inFlight?.promise === promise) entry.inFlight = undefined
          throw error
        },
      )
      entry.inFlight = { generation: startGen, patternsKey, promise }
      return promise
    }
  }

  invalidate(rawKey: string): void {
    const entry = this.entries.get(normalizeCheckoutCacheKey(rawKey))
    if (!entry) return
    entry.generation++
    entry.value = undefined
    entry.patternsKey = undefined
    entry.completedAt = undefined
  }

  invalidateAll(): void {
    for (const entry of this.entries.values()) {
      entry.generation++
      entry.value = undefined
      entry.patternsKey = undefined
      entry.completedAt = undefined
    }
  }

  clear(): void {
    this.entries.clear()
  }
}

export interface ReflogEntry {
  sha: string
  subject: string
}

export interface ReflogFileStat {
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}

interface ReflogFileCacheEntry extends ReflogFileStat {
  entries: ReflogEntry[]
}

/** Small insertion-ordered map that evicts the oldest entry when full instead of clearing everything. */
class BoundedMap<K, V> {
  private readonly map = new Map<K, V>()

  constructor(private readonly limit: number) {}

  get(key: K): V | undefined {
    return this.map.get(key)
  }

  has(key: K): boolean {
    return this.map.has(key)
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    } else if (this.map.size >= this.limit) {
      const oldest = this.map.keys().next()
      if (!oldest.done) this.map.delete(oldest.value)
    }
    this.map.set(key, value)
  }

  delete(key: K): void {
    this.map.delete(key)
  }

  get size(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }
}

export interface CheckoutScanMemoLimits {
  ancestor?: number
  firstParent?: number
  nonAncestorMerge?: number
  unpushedCount?: number
  reflogFile?: number
}

/**
 * Bounded memoization layer for immutable SHA-keyed checkout scan facts and
 * stat-validated reflog tails. Keyed by normalized `commonDir` so linked
 * worktrees of the same repository share cached results.
 */
export class CheckoutScanMemo {
  private readonly ancestorCache: BoundedMap<string, boolean>
  private readonly firstParentCache: BoundedMap<string, boolean>
  private readonly nonAncestorMergeCache: BoundedMap<string, number | null>
  private readonly unpushedCountCache: BoundedMap<string, number>
  private readonly reflogFileCache: BoundedMap<string, ReflogFileCacheEntry>

  constructor(limits: CheckoutScanMemoLimits = {}) {
    this.ancestorCache = new BoundedMap(limits.ancestor ?? 4000)
    this.firstParentCache = new BoundedMap(limits.firstParent ?? 4000)
    this.nonAncestorMergeCache = new BoundedMap(limits.nonAncestorMerge ?? 2000)
    this.unpushedCountCache = new BoundedMap(limits.unpushedCount ?? 4000)
    this.reflogFileCache = new BoundedMap(limits.reflogFile ?? 500)
  }

  private shaKey(commonDir: string, a: string, b: string): string {
    return `${normalizeCheckoutCacheKey(commonDir)}\0${a}\0${b}`
  }

  private reflogKey(logPath: string, limit: number): string {
    return `${normalizeCheckoutCacheKey(logPath)}\0${limit}`
  }

  getAncestor(commonDir: string, targetSha: string, tipSha: string): boolean | undefined {
    return this.ancestorCache.get(this.shaKey(commonDir, targetSha, tipSha))
  }

  setAncestor(commonDir: string, targetSha: string, tipSha: string, isAncestor: boolean): void {
    this.ancestorCache.set(this.shaKey(commonDir, targetSha, tipSha), isAncestor)
  }

  getFirstParent(commonDir: string, targetSha: string, tipSha: string): boolean | undefined {
    return this.firstParentCache.get(this.shaKey(commonDir, targetSha, tipSha))
  }

  setFirstParent(commonDir: string, targetSha: string, tipSha: string, onFirstParent: boolean): void {
    this.firstParentCache.set(this.shaKey(commonDir, targetSha, tipSha), onFirstParent)
  }

  getNonAncestorMerge(commonDir: string, targetSha: string, tipSha: string): number | null | undefined {
    return this.nonAncestorMergeCache.get(this.shaKey(commonDir, targetSha, tipSha))
  }

  setNonAncestorMerge(commonDir: string, targetSha: string, tipSha: string, landedCount: number | null): void {
    this.nonAncestorMergeCache.set(this.shaKey(commonDir, targetSha, tipSha), landedCount)
  }

  getUnpushedCount(commonDir: string, baseSha: string, tipSha: string): number | undefined {
    return this.unpushedCountCache.get(this.shaKey(commonDir, baseSha, tipSha))
  }

  setUnpushedCount(commonDir: string, baseSha: string, tipSha: string, count: number): void {
    this.unpushedCountCache.set(this.shaKey(commonDir, baseSha, tipSha), count)
  }

  getReflog(logPath: string, limit: number, stat: ReflogFileStat): ReflogEntry[] | undefined {
    const cached = this.reflogFileCache.get(this.reflogKey(logPath, limit))
    if (
      !cached ||
      cached.ino !== stat.ino ||
      cached.size !== stat.size ||
      cached.mtimeNs !== stat.mtimeNs ||
      cached.ctimeNs !== stat.ctimeNs
    ) {
      return undefined
    }
    return cached.entries
  }

  setReflog(logPath: string, limit: number, stat: ReflogFileStat, entries: ReflogEntry[]): void {
    this.reflogFileCache.set(this.reflogKey(logPath, limit), {
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      entries,
    })
  }

  deleteReflog(logPath: string, limit: number): void {
    this.reflogFileCache.delete(this.reflogKey(logPath, limit))
  }

  clear(): void {
    this.ancestorCache.clear()
    this.firstParentCache.clear()
    this.nonAncestorMergeCache.clear()
    this.unpushedCountCache.clear()
    this.reflogFileCache.clear()
  }
}
