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
