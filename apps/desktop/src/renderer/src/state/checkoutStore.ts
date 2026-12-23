/**
 * Renderer singleton instance and React hooks for the unified
 * `CheckoutCoordinator`. Every periodic consumer of checkout summaries (Agents
 * panel, global agents indicator, left panel, commit-graph WIP rows) reads
 * through this module so each canonical repository has at most one scheduler.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { CheckoutSummary, RepoInfo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import {
  CheckoutCoordinator,
  type CheckoutRepoSnapshot,
  type CheckoutSubscription,
} from '@renderer/state/checkoutCoordinator'
import { useApp } from '@renderer/state/appStore'
import { pathKey } from '@renderer/util/paths'

export const checkoutCoordinator = new CheckoutCoordinator({
  fetchCheckouts: (repoPath, options) =>
    api.git?.checkouts ? api.git.checkouts(repoPath, options) : Promise.resolve([]),
  formatError: errorMessage,
})

/** Canonical repository key shared across all worktrees of the same Git repository. */
export function canonicalCheckoutRepoKey(repoPath: string, info: RepoInfo | null | undefined): string {
  return pathKey(info?.commonDir ?? info?.mainWorktreePath ?? repoPath)
}

/** Resolve the canonical checkout key for `repoPath`, falling back to any open store's `RepoInfo`. */
export function resolveCheckoutRepoKey(repoPath: string, info?: RepoInfo | null): string {
  if (info) return canonicalCheckoutRepoKey(repoPath, info)
  const storeInfo = useApp.getState().repoStores[repoPath]?.getState().info ?? null
  return canonicalCheckoutRepoKey(repoPath, storeInfo)
}

/** Force an immediate refresh for `repoPath` if any view is currently subscribed to its repository. */
export function refreshCheckoutsForRepo(repoPath: string, info?: RepoInfo | null): Promise<void> {
  return checkoutCoordinator.refreshNow(resolveCheckoutRepoKey(repoPath, info), { force: true })
}

export interface UseRepoCheckoutsOptions {
  repoKey: string
  fetchPath: string
  enabled?: boolean
  working?: boolean
}

export interface UseRepoCheckoutsResult {
  checkouts: CheckoutSummary[] | null
  error: string
  schedule: () => void
  refreshNow: (options?: { force?: boolean }) => Promise<void>
  setWorking: (working: boolean) => void
}

/** Subscribe a single view to the unified checkout snapshot for one canonical repository. */
export function useRepoCheckouts({
  repoKey,
  fetchPath,
  enabled = true,
  working = false,
}: UseRepoCheckoutsOptions): UseRepoCheckoutsResult {
  const [snapshot, setSnapshot] = useState<CheckoutRepoSnapshot>(() =>
    enabled ? checkoutCoordinator.getSnapshot(repoKey) : { checkouts: null, error: '' },
  )
  const subRef = useRef<CheckoutSubscription | null>(null)
  const workingRef = useRef(working)
  const fetchPathRef = useRef(fetchPath)
  workingRef.current = working
  fetchPathRef.current = fetchPath

  useEffect(() => {
    if (!enabled) {
      setSnapshot({ checkouts: null, error: '' })
      return
    }
    setSnapshot(checkoutCoordinator.getSnapshot(repoKey))
    const sub = checkoutCoordinator.subscribe(repoKey, {
      fetchPath: fetchPathRef.current,
      working: workingRef.current,
      onUpdate: setSnapshot,
    })
    subRef.current = sub
    return () => {
      sub.unsubscribe()
      if (subRef.current === sub) subRef.current = null
    }
  }, [repoKey, enabled])

  useEffect(() => {
    subRef.current?.setWorking(working)
  }, [working])

  useEffect(() => {
    subRef.current?.setFetchPath(fetchPath)
  }, [fetchPath])

  const schedule = useCallback(() => {
    subRef.current?.schedule()
  }, [])

  const refreshNow = useCallback((options?: { force?: boolean }) => {
    return subRef.current ? subRef.current.refreshNow(options) : Promise.resolve()
  }, [])

  const setWorking = useCallback((nextWorking: boolean) => {
    workingRef.current = nextWorking
    subRef.current?.setWorking(nextWorking)
  }, [])

  return {
    checkouts: snapshot.checkouts,
    error: snapshot.error,
    schedule,
    refreshNow,
    setWorking,
  }
}

export interface MultiRepoCheckoutTarget {
  repoKey: string
  fetchPath: string
  working: boolean
  seq: number
}

/**
 * Subscribe to multiple canonical repositories at once without tearing down
 * unaffected subscriptions when individual targets update or change working state.
 */
export function useMultiRepoCheckouts(
  targets: readonly MultiRepoCheckoutTarget[],
  options: { refreshKey?: number } = {},
): Readonly<Record<string, readonly CheckoutSummary[]>> {
  const refreshKey = options.refreshKey ?? 0
  const [byRepo, setByRepo] = useState<Readonly<Record<string, readonly CheckoutSummary[]>>>({})
  const subsRef = useRef<Map<string, { sub: CheckoutSubscription; lastSeq: number }>>(new Map())
  const lastRefreshKeyRef = useRef(refreshKey)

  useEffect(() => {
    const subs = subsRef.current
    const activeKeys = new Set(targets.map((target) => target.repoKey))
    let snapshotChanged = false
    const snapshotPatch: Record<string, readonly CheckoutSummary[]> = {}

    for (const [key, entry] of [...subs.entries()]) {
      if (!activeKeys.has(key)) {
        entry.sub.unsubscribe()
        subs.delete(key)
        snapshotChanged = true
      }
    }

    for (const target of targets) {
      const existing = subs.get(target.repoKey)
      if (existing) {
        existing.sub.setFetchPath(target.fetchPath)
        existing.sub.setWorking(target.working)
        if (existing.lastSeq !== target.seq) {
          existing.lastSeq = target.seq
          existing.sub.schedule()
        }
        continue
      }

      const key = target.repoKey
      const sub = checkoutCoordinator.subscribe(key, {
        fetchPath: target.fetchPath,
        working: target.working,
        onUpdate: (next) => {
          if (!next.checkouts) return
          setByRepo((prev) => {
            if (prev[key] === next.checkouts) return prev
            return { ...prev, [key]: next.checkouts! }
          })
        },
      })
      subs.set(key, { sub, lastSeq: target.seq })
      const current = sub.getSnapshot()
      if (current.checkouts) {
        snapshotPatch[key] = current.checkouts
        snapshotChanged = true
      }
    }

    if (snapshotChanged) {
      setByRepo((prev) => {
        const next: Record<string, readonly CheckoutSummary[]> = {}
        for (const [key, list] of Object.entries(prev)) {
          if (activeKeys.has(key)) next[key] = list
        }
        Object.assign(next, snapshotPatch)
        return next
      })
    }

    if (lastRefreshKeyRef.current !== refreshKey) {
      lastRefreshKeyRef.current = refreshKey
      for (const entry of subs.values()) {
        void entry.sub.refreshNow({ force: true })
      }
    }
  }, [targets, refreshKey])

  useEffect(() => {
    const subs = subsRef.current
    return () => {
      for (const entry of subs.values()) {
        entry.sub.unsubscribe()
      }
      subs.clear()
    }
  }, [])

  return byRepo
}
