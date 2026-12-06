/**
 * Pure scheduler for automatic background fetching across all open repositories.
 * Kept free of DOM/Electron/Zustand imports so it can run directly in Node unit tests.
 */

export interface AutoFetchTarget {
  /** Deduplication key (typically normalized `commonDir`). */
  key: string
  repoPath: string
  /** Whether the repository is currently eligible to start a fetch (loaded, idle, has remotes). */
  canFetch: boolean
}

export interface ClaimOptions {
  enabled: boolean
  intervalMinutes: number
  now: number
  onSkip?: (target: AutoFetchTarget) => void
}

export class AutoFetchScheduler {
  private lastAttemptAt = new Map<string, number>()
  private inFlight = new Set<string>()
  private failed = new Set<string>()

  /** Register newly opened targets at `now` and prune targets no longer open (unless still in flight). */
  syncTargets(targets: readonly AutoFetchTarget[], now: number): void {
    const activeKeys = new Set(targets.map((target) => target.key))
    for (const target of targets) {
      if (!this.lastAttemptAt.has(target.key)) {
        this.lastAttemptAt.set(target.key, now)
      }
    }
    for (const key of [...this.lastAttemptAt.keys()]) {
      if (!activeKeys.has(key) && !this.inFlight.has(key)) {
        this.lastAttemptAt.delete(key)
        this.failed.delete(key)
      }
    }
  }

  /** Record a manual fetch/pull so the automatic interval resets from `now`. */
  markFetched(key: string, now: number): void {
    this.lastAttemptAt.set(key, now)
    this.failed.delete(key)
  }

  /** Allow targets whose previous automatic fetch failed to retry on the next tick. */
  retryFailed(): void {
    for (const key of this.failed) {
      this.lastAttemptAt.set(key, 0)
    }
  }

  /** Claim all eligible targets whose interval has elapsed. Busy/unready targets keep their timestamp so they run as soon as free. */
  claimDue(targets: readonly AutoFetchTarget[], options: ClaimOptions): AutoFetchTarget[] {
    this.syncTargets(targets, options.now)
    if (!options.enabled) return []
    const intervalMs = Math.max(1, options.intervalMinutes) * 60_000
    const due: AutoFetchTarget[] = []
    for (const target of targets) {
      if (this.inFlight.has(target.key)) continue
      const last = this.lastAttemptAt.get(target.key) ?? options.now
      if (options.now - last < intervalMs) continue
      if (!target.canFetch) {
        options.onSkip?.(target)
        continue
      }
      this.inFlight.add(target.key)
      due.push(target)
    }
    return due
  }

  /** Complete an in-flight automatic fetch and record whether it succeeded. */
  finish(key: string, ok: boolean, now: number): void {
    this.inFlight.delete(key)
    this.lastAttemptAt.set(key, now)
    if (ok) this.failed.delete(key)
    else this.failed.add(key)
  }
}
