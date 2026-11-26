/**
 * The activity log as the interface holds it: the application's own lines, and
 * each repository's. The main process records them and sends each new one.
 */
import { create, type StoreApi } from 'zustand'
import type { ActivityEntry, ActivityScope } from '@shared/activity'
import { api } from '@renderer/api/client'

const NONE: ActivityEntry[] = []

interface ActivityState {
  application: ActivityEntry[]
  repositories: Record<string, ActivityEntry[] | undefined>
  /** Take what the main process has kept of one log, for a panel just opened. */
  load: (scope: ActivityScope, repoPath?: string) => Promise<void>
  add: (entry: ActivityEntry) => void
  clear: (scope: ActivityScope, repoPath?: string) => Promise<void>
}

const logOf = (state: ActivityState, scope: ActivityScope, repoPath?: string): ActivityEntry[] =>
  scope === 'application' ? state.application : state.repositories[repoPath ?? ''] ?? NONE

export const useActivity = create<ActivityState>()((set, get) => ({
  application: [],
  repositories: {},

  load: async (scope, repoPath) => {
    try {
      const entries = await api.app.activityLog(scope, repoPath)
      // Nothing came in while it was fetched: what was kept is the whole of it.
      if (logOf(get(), scope, repoPath).length === 0) put(set, scope, repoPath, entries)
    } catch {
      // A log is for looking at: when it cannot be read there is nothing to show.
    }
  },

  add: (entry) => {
    const log = logOf(get(), entry.scope, entry.repoPath ?? undefined)
    // The line is already there when the whole log arrived after it was recorded.
    if (log.some((line) => line.id === entry.id)) return
    put(set, entry.scope, entry.repoPath ?? undefined, [...log, entry].slice(-1000))
  },

  clear: async (scope, repoPath) => {
    put(set, scope, repoPath, [])
    await api.app.clearActivity(scope, repoPath).catch(() => undefined)
  },
}))

function put(set: StoreApi<ActivityState>['setState'], scope: ActivityScope, repoPath: string | undefined, entries: ActivityEntry[]): void {
  if (scope === 'application') set({ application: entries })
  else set((state) => ({ repositories: { ...state.repositories, [repoPath ?? '']: entries } }))
}
