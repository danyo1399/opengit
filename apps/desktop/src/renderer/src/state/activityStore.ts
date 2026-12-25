/**
 * The activity log as the interface holds it: the application's own lines, and
 * each repository's. The main process records them and sends each new one.
 */
import { create, type StoreApi } from 'zustand'
import type { ActivityEntry, ActivityScope } from '@shared/activity'
import { api } from '@renderer/api/client'
import { pathKey, samePath } from '@renderer/util/paths'

const NONE: ActivityEntry[] = []

interface ActivityState {
  application: ActivityEntry[]
  bot: ActivityEntry[]
  repositories: Record<string, ActivityEntry[] | undefined>
  repoPaths: string[]
  unseenErrors: number
  viewing: boolean
  /** Take what the main process has kept of one log, merging with any lines already received. */
  load: (scope: ActivityScope, repoPath?: string) => Promise<void>
  loadRepos: () => Promise<void>
  setViewing: (viewing: boolean) => void
  add: (entry: ActivityEntry) => void
  clear: (scope: ActivityScope, repoPath?: string) => Promise<void>
}

const clearGen = new Map<string, number>()

const logKey = (scope: ActivityScope, repoPath?: string): string =>
  scope === 'application' ? 'application' : scope === 'bot' ? 'bot' : `repository:${repoPath ? pathKey(repoPath) : ''}`

const repoEntryKey = (repositories: Record<string, ActivityEntry[] | undefined>, repoPath?: string): string => {
  if (!repoPath) return ''
  if (repositories[repoPath]) return repoPath
  const existing = Object.keys(repositories).find((key) => samePath(key, repoPath))
  return existing ?? repoPath
}

const logOf = (state: ActivityState, scope: ActivityScope, repoPath?: string): ActivityEntry[] => {
  if (scope === 'application') return state.application
  if (scope === 'bot') return state.bot
  const key = repoEntryKey(state.repositories, repoPath)
  return state.repositories[key] ?? NONE
}

function mergeEntries(
  existing: readonly ActivityEntry[],
  incoming: readonly ActivityEntry[],
  scope: ActivityScope,
): ActivityEntry[] {
  if (existing.length === 0) return incoming.slice(-1000)
  if (incoming.length === 0) return existing.slice(-1000)
  const byId = new Map<number, ActivityEntry>()
  const byExchangeId = new Map<string, ActivityEntry>()

  const putEntry = (entry: ActivityEntry) => {
    if (entry.aiExchangeId) {
      const prev = byExchangeId.get(entry.aiExchangeId)
      if (prev) {
        // Prefer the live positive-id entry over a hydrated negative-id placeholder.
        if (prev.id > 0 && entry.id < 0) return
        byId.delete(prev.id)
      }
      byExchangeId.set(entry.aiExchangeId, entry)
    }
    byId.set(entry.id, entry)
  }

  for (const entry of existing) putEntry(entry)
  for (const entry of incoming) putEntry(entry)
  return [...byId.values()]
    .sort((a, b) => (scope === 'bot' ? a.at - b.at || a.id - b.id : a.id - b.id))
    .slice(-1000)
}

function mergeRepoPaths(existing: readonly string[], incoming: readonly string[]): string[] {
  const result = [...existing]
  for (const repoPath of incoming) {
    if (!repoPath || result.some((item) => samePath(item, repoPath))) continue
    result.push(repoPath)
  }
  return result
}

export const useActivity = create<ActivityState>()((set, get) => ({
  application: [],
  bot: [],
  repositories: {},
  repoPaths: [],
  unseenErrors: 0,
  viewing: false,

  load: async (scope, repoPath) => {
    const key = logKey(scope, repoPath)
    const gen = clearGen.get(key) ?? 0
    try {
      const entries = await api.app.activityLog(scope, repoPath)
      if ((clearGen.get(key) ?? 0) !== gen) return
      const merged = mergeEntries(logOf(get(), scope, repoPath), entries, scope)
      put(set, scope, repoPath, merged)
      if (scope === 'repository' && repoPath && entries.length > 0) {
        set((state) => ({ repoPaths: mergeRepoPaths(state.repoPaths, [repoPath]) }))
      }
    } catch {
      // A log is for looking at: when it cannot be read there is nothing to show.
    }
  },

  loadRepos: async () => {
    try {
      const paths = await api.app.activityRepositories()
      set((state) => ({ repoPaths: mergeRepoPaths(state.repoPaths, paths) }))
    } catch {
      // Best-effort discovery of repositories with logged entries.
    }
  },

  setViewing: (viewing) => set((state) => ({ viewing, unseenErrors: viewing ? 0 : state.unseenErrors })),

  add: (entry) => {
    const repoPath = entry.repoPath ?? undefined
    const log = logOf(get(), entry.scope, repoPath)
    // The line is already there when the whole log arrived after it was recorded.
    if (log.some((line) => line.id === entry.id)) return
    const nextLog = entry.aiExchangeId
      ? [...log.filter((line) => line.aiExchangeId !== entry.aiExchangeId), entry]
          .sort((a, b) => (entry.scope === 'bot' ? a.at - b.at || a.id - b.id : a.id - b.id))
          .slice(-1000)
      : [...log, entry].slice(-1000)
    put(set, entry.scope, repoPath, nextLog)
    set((state) => ({
      ...(entry.scope === 'repository' && repoPath ? { repoPaths: mergeRepoPaths(state.repoPaths, [repoPath]) } : {}),
      ...(!entry.ok && !state.viewing ? { unseenErrors: state.unseenErrors + 1 } : {}),
    }))
  },

  clear: async (scope, repoPath) => {
    const key = logKey(scope, repoPath)
    clearGen.set(key, (clearGen.get(key) ?? 0) + 1)
    put(set, scope, repoPath, [])
    await api.app.clearActivity(scope, repoPath).catch(() => undefined)
  },
}))

function put(set: StoreApi<ActivityState>['setState'], scope: ActivityScope, repoPath: string | undefined, entries: ActivityEntry[]): void {
  if (scope === 'application') {
    set({ application: entries })
  } else if (scope === 'bot') {
    set({ bot: entries })
  } else {
    set((state) => {
      const key = repoEntryKey(state.repositories, repoPath)
      return { repositories: { ...state.repositories, [key]: entries } }
    })
  }
}
