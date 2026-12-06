import { useEffect } from 'react'
import type { StoreApi } from 'zustand'
import { useApp, type Tab } from '@renderer/state/appStore'
import { fetch } from '@renderer/state/actions/remote'
import { AutoFetchScheduler, type AutoFetchTarget } from '@renderer/state/autoFetchScheduler'
import type { RepoState } from '@renderer/state/repoStore'
import { log } from '@renderer/util/log'
import { pathKey } from '@renderer/util/paths'

const TICK_MS = 30_000

const scheduler = new AutoFetchScheduler()

/** Record that a repository was just fetched or pulled manually so the auto-fetch interval resets. */
export function recordRepoFetched(commonDirOrPath: string): void {
  scheduler.markFetched(pathKey(commonDirOrPath), Date.now())
}

type SkipReason = 'not-loaded' | 'operation' | 'no-remotes' | 'busy'

interface ScheduledTarget extends AutoFetchTarget {
  store?: StoreApi<RepoState>
  skipReason?: SkipReason
}

function skipReasonFor(
  store: StoreApi<RepoState> | undefined,
  state: RepoState | undefined,
  busy: Record<string, string | undefined>,
): SkipReason | undefined {
  if (!store || !state || !state.loaded) return 'not-loaded'
  if (state.operation) return 'operation'
  if (state.remotes.length === 0) return 'no-remotes'
  if (busy[state.path]) return 'busy'
  return undefined
}

function collectTargets(): ScheduledTarget[] {
  const { tabs, repoStores, busy } = useApp.getState()
  const seen = new Set<string>()
  const targets: ScheduledTarget[] = []
  for (const tab of tabs) {
    if (tab.kind !== 'repo') continue
    const key = pathKey(tab.commonDir || tab.repoPath)
    if (seen.has(key)) continue
    seen.add(key)
    const store = repoStores[tab.repoPath]
    const state = store?.getState()
    const skipReason = skipReasonFor(store, state, busy)
    targets.push({ key, repoPath: tab.repoPath, canFetch: skipReason === undefined, store, skipReason })
  }
  return targets
}

function refreshAllOpenRepos(): void {
  const { tabs, repoStores } = useApp.getState()
  const seen = new Set<string>()
  for (const tab of tabs) {
    if (tab.kind !== 'repo') continue
    if (seen.has(tab.repoPath)) continue
    seen.add(tab.repoPath)
    const store = repoStores[tab.repoPath]
    if (store) void store.getState().refresh('refs')
  }
}

/**
 * Keeps every open repository current across tab switches and background windows:
 * refreshes when the window regains focus, and fetches automatically on the
 * interval chosen in preferences.
 */
export function useReposLifecycle(): void {
  useEffect(() => {
    const tick = () => {
      const targets = collectTargets()
      const { autoFetch: enabled, autoFetchInterval: intervalMinutes } = useApp.getState().settings
      const due = scheduler.claimDue(targets, {
        enabled,
        intervalMinutes,
        now: Date.now(),
        onSkip: (target) => {
          const scheduled = target as ScheduledTarget
          log.debug('autofetch', 'skipped', { repo: scheduled.repoPath, reason: scheduled.skipReason ?? 'ineligible' })
        },
      })
      for (const target of due as ScheduledTarget[]) {
        const store = target.store
        if (!store) {
          log.debug('autofetch', 'skipped', { repo: target.repoPath, reason: 'not-loaded' })
          scheduler.finish(target.key, false, Date.now())
          continue
        }
        log.debug('autofetch', 'started', { repo: target.repoPath })
        void fetch(store, { automatic: true }).then(
          (ok) => scheduler.finish(target.key, ok, Date.now()),
          () => scheduler.finish(target.key, false, Date.now()),
        )
      }
    }

    const onFocus = () => {
      refreshAllOpenRepos()
      tick()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') tick()
    }
    const onOnline = () => {
      scheduler.retryFailed()
      tick()
    }

    tick()
    const timer = window.setInterval(tick, TICK_MS)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', onOnline)

    const unsubscribe = useApp.subscribe((state, previous) => {
      if (
        state.settings.autoFetch !== previous.settings.autoFetch ||
        state.settings.autoFetchInterval !== previous.settings.autoFetchInterval ||
        state.tabs !== previous.tabs
      ) {
        tick()
      }
    })

    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', onOnline)
      unsubscribe()
    }
  }, [])
}

export type { Tab }
