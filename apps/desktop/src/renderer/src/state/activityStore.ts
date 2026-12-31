/**
 * The activity log as the interface holds it: the application's own lines, and
 * each repository's. The main process records them and sends each new one.
 *
 * Also persists Activity log UI view state (scope, bot filter, search filter,
 * errors-only toggle, expanded entry, per-log scroll offset / live-follow
 * anchor, and open AI Request Inspector state) across tab/view switches within
 * the active profile session.
 */
import { create, type StoreApi } from 'zustand'
import type { ActivityEntry, ActivityScope } from '@shared/activity'
import { DEFAULT_PROFILE } from '@shared/profiles'
import { api } from '@renderer/api/client'
import { pathKey, samePath } from '@renderer/util/paths'

const NONE: ActivityEntry[] = []

export type ActivityInspectorTab = 'request' | 'response' | 'raw' | 'cache'

export interface OpenInspectorOptions {
  initialTab?: ActivityInspectorTab
  /** Allow opening pruned/metrics-only exchanges that are not present in the retained activity log. */
  allowMetricsOnly?: boolean
}

export interface ActivityScrollState {
  scrollTop: number
  atEnd: boolean
}

export interface ActivityInspectorUiState {
  tab: ActivityInspectorTab
  search: string
  openMap: Record<string, boolean>
  defaultExpanded: boolean
  earlierContextExpanded: boolean
  helpOpen: boolean
  scrollTop: number
}

export interface ActivityInspectorState extends ActivityInspectorUiState {
  exchangeId: string | null
}

export const DEFAULT_ACTIVITY_SCROLL: ActivityScrollState = Object.freeze({
  scrollTop: 0,
  atEnd: true,
})

function createDefaultInspectorState(): ActivityInspectorState {
  return {
    exchangeId: null,
    tab: 'request',
    search: '',
    openMap: {},
    defaultExpanded: true,
    earlierContextExpanded: false,
    helpOpen: false,
    scrollTop: 0,
  }
}

export interface ActivityViewStateFields {
  /** User-chosen scope, or null before explicit choice (defaults to repository when available, else application). */
  scope: ActivityScope | null
  selectedBotId: string
  filter: string
  errorsOnly: boolean
  expandedId: number | null
  inspector: ActivityInspectorState
  scrollByLog: Record<string, ActivityScrollState | undefined>
}

function createInitialViewState(): ActivityViewStateFields {
  return {
    scope: null,
    selectedBotId: '',
    filter: '',
    errorsOnly: false,
    expandedId: null,
    inspector: createDefaultInspectorState(),
    scrollByLog: {},
  }
}

export interface ActivityState extends ActivityViewStateFields {
  profileId: string
  application: ActivityEntry[]
  bot: ActivityEntry[]
  repositories: Record<string, ActivityEntry[] | undefined>
  repoPaths: string[]
  reposLoaded: boolean
  loadedLogs: Record<string, boolean | undefined>
  unseenErrors: number
  viewing: boolean
  /** Take what the main process has kept of one log, merging with any lines already received. */
  load: (scope: ActivityScope, repoPath?: string) => Promise<void>
  loadRepos: () => Promise<void>
  setViewing: (viewing: boolean) => void
  add: (entry: ActivityEntry) => void
  clear: (scope: ActivityScope, repoPath?: string) => Promise<void>
  // Persistent view state mutations
  setScope: (scope: ActivityScope) => void
  setSelectedBotId: (botId: string) => void
  setFilter: (filter: string) => void
  setErrorsOnly: (errorsOnly: boolean) => void
  toggleErrorsOnly: () => void
  setExpandedId: (id: number | null) => void
  toggleExpandedId: (id: number) => void
  openInspector: (exchangeId: string, options?: OpenInspectorOptions) => void
  updateInspectorUi: (patch: Partial<ActivityInspectorUiState>) => void
  closeInspector: () => void
  setScrollState: (scrollKey: string, state: ActivityScrollState) => void
  /** Clear UI view state (scope, filters, selection, expanded entry, inspector, scroll offsets) while keeping loaded logs. */
  resetViewState: () => void
  /** Isolate logs and view state across profiles: resets everything when the active profile id changes. */
  syncProfile: (profileId: string) => void
  /** Full store reset (logs + view state) for profile switch and tests. */
  reset: (profileId?: string) => void
}

const clearGen = new Map<string, number>()
const metricsOnlyInspectorIds = new Set<string>()

export const activityLogKey = (scope: ActivityScope, repoPath?: string): string =>
  scope === 'application' ? 'application' : scope === 'bot' ? 'bot' : `repository:${repoPath ? pathKey(repoPath) : ''}`

export const activityScrollKey = (scope: ActivityScope, repoPath?: string, selectedBotId?: string): string => {
  if (scope === 'application') return 'application'
  if (scope === 'bot') return `bot:${selectedBotId || '*'}`
  return `repository:${repoPath ? pathKey(repoPath) : ''}`
}

export function resolveActivityScope(scope: ActivityScope | null, hasRepo: boolean): ActivityScope {
  if (scope === 'bot') return 'bot'
  if (scope === 'application') return 'application'
  if (scope === 'repository') return hasRepo ? 'repository' : 'application'
  return hasRepo ? 'repository' : 'application'
}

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

function entryExistsInLogs(
  state: Pick<ActivityState, 'application' | 'bot' | 'repositories'>,
  entryId: number,
): boolean {
  if (state.application.some((e) => e.id === entryId)) return true
  if (state.bot.some((e) => e.id === entryId)) return true
  for (const list of Object.values(state.repositories)) {
    if (list?.some((e) => e.id === entryId)) return true
  }
  return false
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

function bumpAllClearGens(): void {
  for (const [key, gen] of clearGen.entries()) {
    clearGen.set(key, gen + 1)
  }
}

export const useActivity = create<ActivityState>()((set, get) => ({
  profileId: DEFAULT_PROFILE.id,
  application: [],
  bot: [],
  repositories: {},
  repoPaths: [],
  reposLoaded: false,
  loadedLogs: {},
  unseenErrors: 0,
  viewing: false,
  ...createInitialViewState(),

  load: async (scope, repoPath) => {
    const key = activityLogKey(scope, repoPath)
    const gen = clearGen.get(key) ?? 0
    const profileBefore = get().profileId
    try {
      const entries = await api.app.activityLog(scope, repoPath)
      if ((clearGen.get(key) ?? 0) !== gen || get().profileId !== profileBefore) return
      const current = get()
      const merged = mergeEntries(logOf(current, scope, repoPath), entries, scope)
      put(set, scope, repoPath, merged)
      set((state) => {
        const nextLoadedLogs = state.loadedLogs[key] ? state.loadedLogs : { ...state.loadedLogs, [key]: true }
        const patch: Partial<ActivityState> = { loadedLogs: nextLoadedLogs }
        if (scope === 'repository' && repoPath && entries.length > 0) {
          patch.repoPaths = mergeRepoPaths(state.repoPaths, [repoPath])
        }
        if (scope === 'bot') {
          if (state.selectedBotId && !merged.some((entry) => entry.botId === state.selectedBotId)) {
            patch.selectedBotId = ''
          }
          if (
            state.inspector.exchangeId &&
            !metricsOnlyInspectorIds.has(state.inspector.exchangeId) &&
            !merged.some((entry) => entry.aiExchangeId === state.inspector.exchangeId)
          ) {
            patch.inspector = createDefaultInspectorState()
          }
        }
        return patch
      })
    } catch {
      // A log is for looking at: when it cannot be read there is nothing to show.
    }
  },

  loadRepos: async () => {
    const profileBefore = get().profileId
    try {
      const paths = await api.app.activityRepositories()
      if (get().profileId !== profileBefore) return
      set((state) => ({ repoPaths: mergeRepoPaths(state.repoPaths, paths), reposLoaded: true }))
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
    const key = activityLogKey(scope, repoPath)
    clearGen.set(key, (clearGen.get(key) ?? 0) + 1)
    set((state) => {
      const nextScrollByLog = { ...state.scrollByLog }
      let nextApplication = state.application
      let nextBot = state.bot
      let nextRepositories = state.repositories
      let nextSelectedBotId = state.selectedBotId
      let nextInspector = state.inspector

      if (scope === 'application') {
        nextApplication = []
        delete nextScrollByLog['application']
      } else if (scope === 'bot') {
        const filterBotId = typeof repoPath === 'string' && repoPath.trim() ? repoPath.trim() : null
        if (filterBotId) {
          nextBot = state.bot.filter((entry) => entry.botId !== filterBotId)
          if (state.selectedBotId === filterBotId) nextSelectedBotId = ''
          delete nextScrollByLog[activityScrollKey('bot', undefined, filterBotId)]
          delete nextScrollByLog[activityScrollKey('bot', undefined, '')]
          if (
            state.inspector.exchangeId &&
            !nextBot.some((entry) => entry.aiExchangeId === state.inspector.exchangeId)
          ) {
            nextInspector = createDefaultInspectorState()
          }
        } else {
          nextBot = []
          nextSelectedBotId = ''
          nextInspector = createDefaultInspectorState()
          for (const scrollKey of Object.keys(nextScrollByLog)) {
            if (scrollKey.startsWith('bot:')) delete nextScrollByLog[scrollKey]
          }
        }
      } else {
        const repoKey = repoEntryKey(state.repositories, repoPath)
        nextRepositories = { ...state.repositories, [repoKey]: [] }
        delete nextScrollByLog[activityScrollKey('repository', repoPath)]
      }

      const nextExpandedId =
        state.expandedId !== null &&
        entryExistsInLogs(
          { application: nextApplication, bot: nextBot, repositories: nextRepositories },
          state.expandedId,
        )
          ? state.expandedId
          : null

      return {
        application: nextApplication,
        bot: nextBot,
        repositories: nextRepositories,
        selectedBotId: nextSelectedBotId,
        inspector: nextInspector,
        expandedId: nextExpandedId,
        scrollByLog: nextScrollByLog,
      }
    })
    await api.app.clearActivity(scope, repoPath).catch(() => undefined)
  },

  setScope: (scope) =>
    set((state) => ({
      scope,
      ...(scope !== 'bot' && state.inspector.exchangeId !== null
        ? { inspector: createDefaultInspectorState() }
        : {}),
    })),

  setSelectedBotId: (selectedBotId) => set({ selectedBotId }),

  setFilter: (filter) => set({ filter }),

  setErrorsOnly: (errorsOnly) => set({ errorsOnly }),

  toggleErrorsOnly: () => set((state) => ({ errorsOnly: !state.errorsOnly })),

  setExpandedId: (expandedId) => set({ expandedId }),

  toggleExpandedId: (id) =>
    set((state) => ({ expandedId: state.expandedId === id ? null : id })),

  openInspector: (exchangeId, options) => {
    if (options?.allowMetricsOnly) {
      metricsOnlyInspectorIds.add(exchangeId)
    } else {
      metricsOnlyInspectorIds.delete(exchangeId)
    }
    set((state) => {
      if (state.inspector.exchangeId === exchangeId) {
        if (options?.initialTab && state.inspector.tab !== options.initialTab) {
          return {
            inspector: {
              ...state.inspector,
              tab: options.initialTab,
              scrollTop: 0,
            },
          }
        }
        return state
      }
      return {
        inspector: {
          ...createDefaultInspectorState(),
          exchangeId,
          ...(options?.initialTab ? { tab: options.initialTab } : {}),
        },
      }
    })
  },

  updateInspectorUi: (patch) =>
    set((state) => {
      if (state.inspector.exchangeId === null) return state
      return {
        inspector: {
          ...state.inspector,
          ...patch,
          ...(patch.openMap !== undefined ? { openMap: { ...patch.openMap } } : {}),
        },
      }
    }),

  closeInspector: () => {
    metricsOnlyInspectorIds.clear()
    set((state) =>
      state.inspector.exchangeId === null ? state : { inspector: createDefaultInspectorState() },
    )
  },

  setScrollState: (scrollKey, scrollState) =>
    set((state) => {
      const normalized: ActivityScrollState = {
        scrollTop: Math.max(0, scrollState.scrollTop),
        atEnd: Boolean(scrollState.atEnd),
      }
      const prev = state.scrollByLog[scrollKey]
      if (prev && prev.scrollTop === normalized.scrollTop && prev.atEnd === normalized.atEnd) {
        return state
      }
      return {
        scrollByLog: {
          ...state.scrollByLog,
          [scrollKey]: normalized,
        },
      }
    }),

  resetViewState: () => set(createInitialViewState()),

  syncProfile: (profileId) => {
    const normalized = profileId || DEFAULT_PROFILE.id
    if (get().profileId === normalized) return
    get().reset(normalized)
  },

  reset: (profileId) => {
    bumpAllClearGens()
    metricsOnlyInspectorIds.clear()
    set({
      profileId: profileId ?? DEFAULT_PROFILE.id,
      application: [],
      bot: [],
      repositories: {},
      repoPaths: [],
      reposLoaded: false,
      loadedLogs: {},
      unseenErrors: 0,
      viewing: false,
      ...createInitialViewState(),
    })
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
