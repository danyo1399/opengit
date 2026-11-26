/**
 * Application state: which tabs are open, settings, and the busy/progress
 * state the main process reports for each repository.
 */
import { create } from 'zustand'
import type { StoreApi } from 'zustand'
import type { GitProgress } from '@opengit/core'
import type { AppInfo, AppSettings, RecentRepo, RepoChangeReason, Workspace } from '@shared/types'
import { DEFAULT_SETTINGS, mergeSettings, type SettingsPatch } from '@shared/settings'
import { DEFAULT_PROFILE, type ProfileList } from '@shared/profiles'
import { setGitHubHosts } from '@shared/github'
import { api, errorMessage } from '@renderer/api/client'
import { setHighlightTheme } from '@renderer/components/diff/highlight'
import { createRepoStore, type RepoState } from '@renderer/state/repoStore'
import { closeTerminals } from '@renderer/state/actions/terminal'
import { followLink } from '@renderer/state/actions/links'
import { toast } from '@renderer/state/uiStore'

export type Tab =
  | { id: string; kind: 'repo'; repoPath: string; name: string }
  | { id: string; kind: 'launchpad' }
  | { id: string; kind: 'preferences' }
  | { id: string; kind: 'activity' }

const LAUNCHPAD_TAB: Tab = { id: 'launchpad', kind: 'launchpad' }
const PREFERENCES_TAB: Tab = { id: 'preferences', kind: 'preferences' }
const ACTIVITY_TAB: Tab = { id: 'activity', kind: 'activity' }
/** Where earlier versions kept the open tabs; read once, when the main process has none written down yet. */
const LEGACY_TABS_STORAGE_KEY = 'opengit.open-tabs'


export interface AppState {
  info: AppInfo | null
  settings: AppSettings
  recentRepos: RecentRepo[]
  workspaces: Workspace[]
  favorites: RecentRepo[]
  /** The profiles, and which one the app runs in. */
  profiles: ProfileList
  /** The GitHub Enterprise Server hosts `gh` is signed in to, which count as GitHub beside github.com. */
  githubHosts: string[]
  tabs: Tab[]
  /** The page shown in the preferences tab, by the id of its section. */
  preferencesSection: string
  /** The tab on screen; null is the welcome screen. */
  activeTabId: string | null
  /** Stores of the repositories open in tabs, by repository path. */
  repoStores: Record<string, StoreApi<RepoState>>
  /** Label of the operation in progress, by repository path. */
  busy: Record<string, string | undefined>
  progress: Record<string, GitProgress | undefined>

  bootstrap: () => Promise<void>
  updateSettings: (patch: SettingsPatch) => Promise<void>
  openRepo: (target: string, options?: { activate?: boolean }) => Promise<Tab | null>
  openWorkspace: (workspace: Workspace) => Promise<void>
  closeTab: (id: string) => void
  activateTab: (id: string | null) => void
  showLaunchpad: () => void
  showPreferences: (section?: string) => void
  refreshProfiles: () => Promise<void>
  /** Note the GitHub hosts `gh` is signed in to, once the main process has asked: repositories on them count as GitHub's. */
  noteGitHubHosts: (hosts: readonly string[]) => void
  showActivity: () => void
  goHome: () => void
  refreshRecents: () => Promise<void>
  /** Add the repository to the favorites, or take it out. */
  toggleFavorite: (repo: RecentRepo) => Promise<void>
  /** Show the favorite at `index`: its tab if it is open, else open it. */
  openFavorite: (index: number) => void
  refreshWorkspaces: () => Promise<void>
  repoChanged: (repoPath: string, reason: RepoChangeReason) => void
  setBusy: (repoPath: string, label: string | undefined) => void
  setProgress: (repoPath: string, progress: GitProgress | undefined) => void
}

/** Apply the theme and text size preference to the document. */
function applyTheme(settings: AppSettings): void {
  const root = document.documentElement
  root.dataset.theme = settings.theme
  root.dataset.uiScale = settings.uiScale
  void setHighlightTheme(settings.theme)
}

/** The repositories open last time: the main process's record, else what an earlier version left in local storage. */
function savedTabPaths(saved: string[] | null): string[] {
  if (saved) return saved
  try {
    const legacy: unknown = JSON.parse(localStorage.getItem(LEGACY_TABS_STORAGE_KEY) ?? '[]')
    return Array.isArray(legacy) ? legacy.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** The settings saves still to finish, in the order they were asked for. */
let savingSettings: Promise<void> = Promise.resolve()

export const useApp = create<AppState>()((set, get) => ({
  info: null,
  settings: DEFAULT_SETTINGS,
  recentRepos: [],
  workspaces: [],
  favorites: [],
  profiles: { current: DEFAULT_PROFILE.id, profiles: [] },
  githubHosts: [],
  tabs: [],
  activeTabId: null,
  preferencesSection: 'general',
  repoStores: {},
  busy: {},
  progress: {},

  bootstrap: async () => {
    const [info, settings, recentRepos, workspaces, favorites, profiles, launchPaths, openTabs] = await Promise.all([
      api.app.getInfo(),
      api.app.getSettings(),
      api.app.getRecentRepos(),
      api.app.getWorkspaces(),
      api.app.getFavorites(),
      api.app.listProfiles(),
      api.app.getLaunchPaths(),
      api.app.getOpenTabs().catch(() => null),
    ])
    applyTheme(settings)
    set({ info, settings, recentRepos, workspaces, favorites, profiles })

    // Repositories named on the command line win over the ones reopened from last time.
    const targets = launchPaths.length > 0 ? launchPaths : settings.reopenLastTabs ? savedTabPaths(openTabs) : []
    if (targets.length === 0) {
      if (settings.startInLaunchpad) set({ tabs: [LAUNCHPAD_TAB], activeTabId: LAUNCHPAD_TAB.id })
    } else {
      let opened = 0
      for (const target of targets) {
        const tab = await get().openRepo(target, { activate: false })
        if (tab) opened++
      }
      const last = get().tabs.filter((tab) => tab.kind === 'repo').at(-1)
      if (opened > 0 && last) get().activateTab(last.id)
    }
    // A link the system handed over before the interface listened is followed now; from now on each arrives as it comes.
    for (const link of await api.app.takeLinks().catch(() => [])) void followLink(link)
  },

  updateSettings: async (patch) => {
    // Applied at once, as an input bound to a setting has to show the key just typed in this render: one
    // that waits for the save is put back to its old value and then set from outside, and its caret jumps to the end.
    const optimistic = mergeSettings(get().settings, patch)
    applyTheme(optimistic)
    set({ settings: optimistic })
    // Saved one at a time and in order, as each keystroke is a save of its own.
    const saved = savingSettings.then(() => api.app.updateSettings(patch))
    const queued = (savingSettings = saved.then(
      () => {},
      () => {},
    ))
    try {
      const settings = await saved
      // Only the last save's answer is taken: an earlier one would undo what was typed since.
      if (savingSettings !== queued) return
      applyTheme(settings)
      set({ settings })
    } catch (error) {
      toast('error', 'Could not save settings', errorMessage(error))
    }
  },

  openRepo: async (target, options = {}) => {
    let repoPath: string
    let name: string
    try {
      const info = await api.repo.inspect(target)
      if (!info) {
        toast('error', 'Not a Git repository', `"${target}" is not inside a Git repository.`)
        return null
      }
      repoPath = info.path
      name = info.name
    } catch (error) {
      toast('error', 'Could not open the repository', errorMessage(error))
      return null
    }

    const state = get()
    const existing = state.tabs.find((tab) => tab.kind === 'repo' && tab.repoPath === repoPath)
    if (existing) {
      if (options.activate !== false) set({ activeTabId: existing.id })
      return existing
    }

    const tab: Tab = { id: `repo:${repoPath}`, kind: 'repo', repoPath, name }
    const store = state.repoStores[repoPath] ?? createRepoStore(repoPath, () => get().settings)
    set((current) => ({
      tabs: [...current.tabs, tab],
      activeTabId: options.activate === false ? current.activeTabId : tab.id,
      repoStores: { ...current.repoStores, [repoPath]: store },
    }))
    void api.repo.watch(repoPath)
    void api.app.addRecentRepo(repoPath).then(() => get().refreshRecents())
    void store.getState().init()
    return tab
  },

  openWorkspace: async (workspace) => {
    for (const repoPath of workspace.repoPaths) {
      await get().openRepo(repoPath, { activate: false })
    }
    const last = get().tabs.filter((tab) => tab.kind === 'repo').at(-1)
    if (last) get().activateTab(last.id)
  },

  closeTab: (id) => {
    const { tabs } = get()
    const index = tabs.findIndex((tab) => tab.id === id)
    if (index < 0) return
    const closing = tabs[index]
    const remaining = tabs.filter((tab) => tab.id !== id)
    const activeId = get().activeTabId === id ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null) : get().activeTabId
    set({ tabs: remaining, activeTabId: activeId })

    if (closing.kind === 'repo') {
      void api.repo.unwatch(closing.repoPath)
      const stillOpen = remaining.some((tab) => tab.kind === 'repo' && tab.repoPath === closing.repoPath)
      if (!stillOpen) {
        const { [closing.repoPath]: closed, ...repoStores } = get().repoStores
        // Its shells must not outlive the repository's view.
        if (closed) closeTerminals(closed)
        set({ repoStores })
      }
    }
  },

  activateTab: (id) => set({ activeTabId: id }),

  showLaunchpad: () =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === LAUNCHPAD_TAB.id) ? state.tabs : [...state.tabs, LAUNCHPAD_TAB],
      activeTabId: LAUNCHPAD_TAB.id,
    })),

  showPreferences: (section = 'general') =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === PREFERENCES_TAB.id) ? state.tabs : [...state.tabs, PREFERENCES_TAB],
      activeTabId: PREFERENCES_TAB.id,
      preferencesSection: section,
    })),

  noteGitHubHosts: (hosts) => {
    setGitHubHosts(hosts)
    // Kept in the state too, so that what depends on it is drawn again.
    set({ githubHosts: [...hosts] })
  },

  refreshProfiles: async () => {
    try {
      set({ profiles: await api.app.listProfiles() })
    } catch (error) {
      toast('error', 'Could not read the profiles', errorMessage(error))
    }
  },

  showActivity: () =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === ACTIVITY_TAB.id) ? state.tabs : [...state.tabs, ACTIVITY_TAB],
      activeTabId: ACTIVITY_TAB.id,
    })),

  goHome: () => set({ activeTabId: null }),

  refreshRecents: async () => {
    try {
      set({ recentRepos: await api.app.getRecentRepos() })
    } catch {
      // Recents are a convenience; ignore failures.
    }
  },

  toggleFavorite: async (repo) => {
    try {
      const favorite = !get().favorites.some((item) => item.path === repo.path)
      set({ favorites: await api.app.setFavorite(repo, favorite) })
    } catch {
      // Favorites are a convenience; ignore failures.
    }
  },

  openFavorite: (index) => {
    const favorite = get().favorites[index]
    if (!favorite) return
    const open = get().tabs.find((tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo' && tab.repoPath === favorite.path)
    if (open) get().activateTab(open.id)
    else void get().openRepo(favorite.path)
  },

  refreshWorkspaces: async () => {
    try {
      set({ workspaces: await api.app.getWorkspaces() })
    } catch {
      // Workspaces are a convenience; ignore failures.
    }
  },

  repoChanged: (repoPath, reason) => {
    const store = get().repoStores[repoPath]
    if (store) void store.getState().refresh(reason)
  },

  setBusy: (repoPath, label) =>
    set((state) => {
      if (state.busy[repoPath] === label) return state
      const busy = { ...state.busy }
      if (label) busy[repoPath] = label
      else delete busy[repoPath]
      return { busy }
    }),

  setProgress: (repoPath, progress) =>
    set((state) => {
      const next = { ...state.progress }
      if (progress) next[repoPath] = progress
      else delete next[repoPath]
      return { progress: next }
    }),
}))

/** The launch sequence; call once when the window opens. */
export async function bootstrapApp(): Promise<void> {
  await useApp.getState().bootstrap()
  // Written down by the main process at once, so that they survive however the app comes to an end:
  // local storage reaches the disk only some time later, and not at all when the app is killed.
  let written = ''
  const persist = () => {
    const paths = useApp.getState().tabs.flatMap((tab) => (tab.kind === 'repo' ? [tab.repoPath] : []))
    const text = JSON.stringify(paths)
    if (text === written) return
    written = text
    api.app.setOpenTabs(paths).catch(() => {
      // Tried again on the next change.
      written = ''
    })
  }
  // What opening the app opened counts as open too: it was open before anything listened for a change.
  persist()
  useApp.subscribe((state, previous) => {
    if (state.tabs !== previous.tabs) persist()
  })
}
