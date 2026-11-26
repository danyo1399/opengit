import { useEffect } from 'react'
import type { StoreApi } from 'zustand'
import { useApp } from '@renderer/state/appStore'
import { fetch } from '@renderer/state/actions/remote'
import type { RepoState } from '@renderer/state/repoStore'

/**
 * Keeps a repository current while its tab is open: refresh when the window
 * regains focus (the user may have used a terminal meanwhile), and fetch
 * automatically on the interval chosen in preferences.
 */
export function useRepoLifecycle(store: StoreApi<RepoState>): void {
  useEffect(() => {
    const refresh = () => void store.getState().refresh('refs')
    window.addEventListener('focus', refresh)

    /** Fetch only when it is safe and useful: nothing else in progress, and the user is here. */
    const autoFetch = () => {
      const state = store.getState()
      if (state.operation || state.remotes.length === 0 || useApp.getState().busy[state.path]) return
      if (!document.hasFocus()) return
      void fetch(store, { automatic: true })
    }

    let timer: number | undefined
    const schedule = () => {
      window.clearInterval(timer)
      const { autoFetch: enabled, autoFetchInterval } = useApp.getState().settings
      if (enabled) timer = window.setInterval(autoFetch, Math.max(1, autoFetchInterval) * 60_000)
    }
    schedule()

    const unsubscribe = useApp.subscribe((state, previous) => {
      if (state.settings.autoFetch !== previous.settings.autoFetch || state.settings.autoFetchInterval !== previous.settings.autoFetchInterval) {
        schedule()
      }
    })

    return () => {
      window.removeEventListener('focus', refresh)
      window.clearInterval(timer)
      unsubscribe()
    }
  }, [store])
}
