/**
 * Application state: which tabs are open, settings, and the busy/progress
 * state the main process reports for each repository.
 */
import { create } from 'zustand'
import type { StoreApi } from 'zustand'
import type { GitProgress } from '@opengit/core'
import type { AppInfo, AppSettings, GitStatus, LiveServerInfo, OpenTabs, RecentRepo, RepoChangeReason, RepoInfo, RepoPinsChangedPayload, RepoPinsStoreData, SavedActiveTab, SavedAgentSession, UpdateState, Workspace } from '@shared/types'
import { EMPTY_REPO_PINS, normalizePinnedRefsList, normalizePinnedWorktreesList, normalizeRepoPinKey } from '@shared/repoPins'
import { parseOpenTabs, snapshotOpenTabs } from '@shared/openTabs'
import { mergeSavedAgentSessions, pickSurvivingRepoStore, sameSessionPath } from '@shared/savedAgentSessions'
import { DEFAULT_SETTINGS, liveServerInstanceKey, mergeSettings, normalizeRepoAliasKey, type SettingsPatch } from '@shared/settings'
import { applyMessageCollapseMaxHeightCssVar } from '@shared/messageCollapse'
import type { DatabaseAlert } from '@shared/notifications'
import { DEFAULT_PROFILE, type ProfileList } from '@shared/profiles'
import { setGitHubHosts } from '@shared/github'
import { ApiError, api, errorMessage } from '@renderer/api/client'
import { reportError, reportGitUnavailable } from '@renderer/state/run'
import { setHighlightTheme } from '@renderer/components/diff/highlight'
import { invalidateTracker } from '@renderer/state/forge'
import { createRepoStore, isWorktreeTerminal, type RepoState, type TerminalTab } from '@renderer/state/repoStore'
import { migrateLegacyLocalStoragePins } from '@renderer/state/repoPinsMigration'
import { adoptCliAgentSession, adoptWorktreeTerminals, closeTerminals, moveTerminal } from '@renderer/state/actions/terminal'
import { followLink } from '@renderer/state/actions/links'
import { notifyInitialUpdateState } from '@renderer/state/actions/updater'
import { useActivity } from '@renderer/state/activityStore'
import { useRunningChats } from '@renderer/state/runningAgentsStore'
import { useCliAgents } from '@renderer/state/cliAgentsStore'
import { useBots } from '@renderer/state/botStore'
import { useDatabase } from '@renderer/state/databaseStore'
import { notifyDatabaseAlert, useNotifications } from '@renderer/state/notificationsStore'
import { usePrompts } from '@renderer/state/promptsStore'
import { toast } from '@renderer/state/uiStore'
import { baseName } from '@renderer/util/format'
import { samePath } from '@renderer/util/paths'

export type Tab =
  | { id: string; kind: 'repo'; repoPath: string; commonDir: string; name: string; worktree?: string }
  | { id: string; kind: 'launchpad' }
  | { id: string; kind: 'repo-management' }
  | { id: string; kind: 'database' }
  | { id: string; kind: 'preferences' }
  | { id: string; kind: 'activity' }
  | { id: string; kind: 'jobs' }
  | { id: string; kind: 'cli-sessions' }
  | { id: string; kind: 'bots-dashboard' }
  | { id: string; kind: 'workflows' }
  | { id: string; kind: 'notifications' }

const LAUNCHPAD_TAB: Tab = { id: 'launchpad', kind: 'launchpad' }
const REPO_MANAGEMENT_TAB: Tab = { id: 'repo-management', kind: 'repo-management' }
const DATABASE_TAB: Tab = { id: 'database', kind: 'database' }
const PREFERENCES_TAB: Tab = { id: 'preferences', kind: 'preferences' }
const ACTIVITY_TAB: Tab = { id: 'activity', kind: 'activity' }
const JOBS_TAB: Tab = { id: 'jobs', kind: 'jobs' }
const CLI_SESSIONS_TAB: Tab = { id: 'cli-sessions', kind: 'cli-sessions' }
const BOTS_DASHBOARD_TAB: Tab = { id: 'bots-dashboard', kind: 'bots-dashboard' }
const WORKFLOWS_TAB: Tab = { id: 'workflows', kind: 'workflows' }
const NOTIFICATIONS_TAB: Tab = { id: 'notifications', kind: 'notifications' }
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
  /** Incremented whenever the Jira PAT account changes so panels and Launchpad refresh. */
  jiraRevision: number
  tabs: Tab[]
  /** The page shown in the preferences tab, by the id of its section. */
  preferencesSection: string
  /** Optional sub-tab within a preferences section (e.g. `'about-me'` inside Bots). */
  preferencesSubTab: string | null
  /** Optional target repository path for repository-scoped preferences sections. */
  preferencesRepoPath: string | null
  /** The repository path selected in the activity log view, if any. */
  activityRepoPath: string | null
  /** The tab on screen; null is the welcome screen. */
  activeTabId: string | null
  /** Stores of the repositories open in tabs, by repository path. */
  repoStores: Record<string, StoreApi<RepoState>>
  /** Cached mapping from normalized repository path to normalized Git commonDir (for alias lookup on unopened repos). */
  repoCommonDirs: Record<string, string>
  /** Paused agent sessions remembered from earlier runs, awaiting lazy resume or dismissal. */
  savedAgentSessions: SavedAgentSession[]
  /** Live CLI agent terminals launched from main process (e.g. by bots) whose repo tab is not open yet. */
  adoptedTerminals: Array<{ repoPath: string; tab: TerminalTab }>
  /** Auto-updater status, progress, and app-wide preference. */
  updateState: UpdateState
  /** Label of the operation in progress, by repository path. */
  busy: Record<string, string | undefined>
  progress: Record<string, GitProgress | undefined>
  /** Running persistent Live Servers, keyed by composite `(repoPath, root)` instance key. */
  liveServers: Record<string, LiveServerInfo>
  /** Profile-scoped pinned refs and pinned worktrees synced from the main-process store. */
  repoPins: RepoPinsStoreData

  bootstrap: () => Promise<void>
  setGitStatus: (gitStatus: GitStatus) => void
  recheckGit: () => Promise<GitStatus>
  receiveLiveServers: (servers: LiveServerInfo[]) => void
  /** Accept pinned-refs / pinned-worktrees snapshots broadcast from the main process. */
  receiveRepoPins: (payload: RepoPinsChangedPayload) => void
  /** Persist ordered pinned refs for `repoKey` in the main-process store and sync open tabs. */
  setRepoPinnedRefs: (repoKey: string, refs: readonly string[]) => Promise<void>
  /** Persist ordered pinned worktrees for `repoKey` in the main-process store. */
  setRepoPinnedWorktrees: (repoKey: string, worktrees: readonly string[]) => Promise<void>
  setUpdateState: (updateState: UpdateState) => void
  /** Accept main-process saved/paused CLI agent sessions broadcasts. */
  receiveSavedAgentSessions: (sessions: SavedAgentSession[]) => void
  /** Forget one paused saved agent session and update disk. */
  dismissSavedAgentSession: (id: string) => void
  /** Drop cached saved entries matching an explicitly closed live terminal tab (without wiping unrelated paused sessions). */
  dismissSavedAgentSessionsForClosedTab: (
    tabId: string,
    cliAgentId?: string,
    legacyIdentity?: { cwd: string; agentId: string; sessionId: string },
  ) => void
  /** Rename one paused saved agent session and update disk. */
  renameSavedAgentSession: (id: string, sessionName: string) => void
  /** Forget every paused saved agent session whose folder is `cwd` and update disk. */
  dismissSavedAgentSessionsForCwd: (cwd: string) => void
  /** Keep paused saved agent sessions on disk (e.g. after a failed worktree removal closed their terminals). */
  preserveSavedAgentSessions: (sessions: readonly SavedAgentSession[]) => void
  updateSettings: (patch: SettingsPatch) => Promise<boolean>
  /** Accept settings pushed from the main process unless this window still has its own saves in flight. */
  receiveSettings: (settings: AppSettings) => void
  /** Cache the canonical Git commonDir for `repoPath` so alias lookups resolve without extra IPC. */
  recordRepoCommonDir: (repoPath: string, commonDir: string) => void
  /** Resolve and cache Git commonDirs for any unopened repository paths not yet known. */
  ensureRepoCommonDirs: (paths?: readonly string[]) => Promise<void>
  openRepo: (
    target: string,
    options?: { activate?: boolean; replaceRepoPath?: string; onlyActivateIfTabId?: string | null },
  ) => Promise<Tab | null>
  openWorkspace: (workspace: Workspace) => Promise<void>
  closeTab: (id: string) => void
  /** Close every open repository tab, unwatching and cleaning up their stores. */
  closeAllRepoTabs: () => void
  /** Unwatch and discard a cached repository store, e.g. after a linked worktree is removed. */
  forgetRepoStore: (repoPath: string) => void
  activateTab: (id: string | null) => void
  showLaunchpad: () => void
  showRepoManagement: () => void
  showDatabase: () => void
  showPreferences: (section?: string, repoPath?: string, subTab?: string | null) => void
  refreshProfiles: () => Promise<void>
  /** Note the GitHub hosts `gh` is signed in to, once the main process has asked: repositories on them count as GitHub's. */
  noteGitHubHosts: (hosts: readonly string[]) => void
  /** Invalidate cached Jira readiness and trigger subscribers to refresh after sign-in/out. */
  noteJiraAccountChanged: () => void
  showActivity: () => void
  showJobs: () => void
  showCliSessions: (agentId?: string) => void
  showBotsDashboard: () => void
  showWorkflows: () => void
  showNotifications: (notificationId?: string) => void
  setActivityRepoPath: (repoPath: string | null) => void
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
  applyMessageCollapseMaxHeightCssVar(root, settings.bots.messageCollapseMaxLines)
  void setHighlightTheme(settings.theme)
}

/** Re-run or clear conflict/overlap checks across open repositories when prediction toggles or rules change. */
function syncConflictChecks(previous: AppSettings, next: AppSettings, repoStores: Record<string, StoreApi<RepoState>>): void {
  if (
    previous.predictTargetConflicts === next.predictTargetConflicts &&
    previous.previewFeatures.overlappingLinesWarning === next.previewFeatures.overlappingLinesWarning &&
    JSON.stringify(previous.conflictPrevention) === JSON.stringify(next.conflictPrevention)
  ) {
    return
  }
  for (const store of Object.values(repoStores)) {
    if (store.getState().loaded) store.getState().refreshConflictChecks()
  }
}

/** The repositories open last time: the main process's record, else what an earlier version left in local storage (default profile only). */
function savedOpenTabs(saved: OpenTabs | null, isDefaultProfile: boolean): OpenTabs {
  if (saved) {
    if (isDefaultProfile) {
      try {
        localStorage.removeItem(LEGACY_TABS_STORAGE_KEY)
      } catch {
        // Ignore storage errors.
      }
    }
    return saved
  }
  if (!isDefaultProfile) return { repoPaths: [], activeTab: null }
  try {
    const raw = localStorage.getItem(LEGACY_TABS_STORAGE_KEY)
    localStorage.removeItem(LEGACY_TABS_STORAGE_KEY)
    const legacy: unknown = JSON.parse(raw ?? '[]')
    return parseOpenTabs(legacy) ?? { repoPaths: [], activeTab: null }
  } catch {
    return { repoPaths: [], activeTab: null }
  }
}

/** The settings saves still to finish, in the order they were asked for. */
let savingSettings: Promise<void> = Promise.resolve()

/** Wait for any in-flight `updateSettings` IPC saves (and their main-process `syncSettings` hooks) to complete. */
export function flushSettingsSaves(): Promise<void> {
  return savingSettings
}
/** Number of `updateSettings` calls still in flight, so an earlier save's broadcast cannot overwrite a newer optimistic value. */
let pendingSettingsSaves = 0
/** Serialized pin saves and in-flight counter so earlier echoes do not clobber newer optimistic updates. */
let savingRepoPins: Promise<void> = Promise.resolve()
let pendingRepoPinSaves = 0
/** Whether `bootstrap` has loaded saved agent sessions yet; nothing writes before then. */
let agentSessionsBootstrapped = false
/** True when tab restore was skipped because Git was unavailable at launch; prevents overwriting saved tabs. */
let skippedTabRestoreForMissingGit = false
/** Last JSON written for saved agent sessions, to skip redundant writes. */
let writtenSavedSessions = ''
/** Normalized repository paths currently being resolved via `api.repo.commonDirs`. */
const pendingCommonDirKeys = new Set<string>()

function knownRepoPaths(state: Pick<AppState, 'recentRepos' | 'favorites' | 'workspaces'>): string[] {
  const paths: string[] = []
  for (const repo of state.favorites) paths.push(repo.path)
  for (const repo of state.recentRepos) paths.push(repo.path)
  for (const workspace of state.workspaces) {
    for (const repoPath of workspace.repoPaths) paths.push(repoPath)
  }
  return paths
}

/** Extract currently running resumable agent sessions from one repository store. */
export function liveSessionsOf(repoPath: string, store: StoreApi<RepoState>): SavedAgentSession[] {
  const result: SavedAgentSession[] = []
  for (const tab of store.getState().terminals) {
    const agent = tab.agent
    if (tab.exitCode !== null || !agent?.id || !agent.sessionId || agent.status?.activity === 'ended') continue
    result.push({
      id: tab.id,
      ...(agent.cliAgentId ? { cliAgentId: agent.cliAgentId } : {}),
      repoPath,
      cwd: tab.cwd ?? repoPath,
      agentId: agent.id,
      agentName: agent.name,
      sessionId: agent.sessionId,
      task: agent.task,
      ...(agent.sessionName ? { sessionName: agent.sessionName } : {}),
      savedAt: agent.savedAt ?? Date.now(),
    })
  }
  return result
}

/** Write every paused and currently running resumable agent session to disk when the list changes. */
export function syncSavedAgentSessions(): void {
  if (!agentSessionsBootstrapped) return
  const { savedAgentSessions, repoStores } = useApp.getState()
  const live = Object.entries(repoStores).flatMap(([repoPath, store]) => liveSessionsOf(repoPath, store))
  const merged = mergeSavedAgentSessions(savedAgentSessions, live)
  const text = JSON.stringify(merged)
  if (text === writtenSavedSessions) return
  writtenSavedSessions = text
  api.app.setSavedAgentSessions(merged).catch(() => {
    // Tried again on the next change.
    writtenSavedSessions = ''
  })
}

export const useApp = create<AppState>()((set, get) => ({
  info: null,
  settings: DEFAULT_SETTINGS,
  recentRepos: [],
  workspaces: [],
  favorites: [],
  profiles: { current: DEFAULT_PROFILE.id, profiles: [] },
  githubHosts: [],
  jiraRevision: 0,
  tabs: [],
  activeTabId: null,
  preferencesSection: 'general',
  preferencesSubTab: null,
  preferencesRepoPath: null,
  activityRepoPath: null,
  repoStores: {},
  repoCommonDirs: {},
  savedAgentSessions: [],
  adoptedTerminals: [],
  updateState: { status: 'idle', autoUpdate: true, receiveReleaseCandidates: false },
  busy: {},
  progress: {},
  liveServers: {},
  repoPins: EMPTY_REPO_PINS,

  receiveLiveServers: (servers) => {
    const liveServers: Record<string, LiveServerInfo> = {}
    for (const server of servers) liveServers[liveServerInstanceKey(server.repoPath, server.root)] = server
    set({ liveServers })
  },

  receiveRepoPins: (payload) => {
    if (pendingRepoPinSaves > 0) return
    set({ repoPins: payload.pins })
    const targetKey = payload.repoKey ? normalizeRepoPinKey(payload.repoKey) : null
    for (const store of Object.values(get().repoStores)) {
      const state = store.getState()
      const storeKey = normalizeRepoPinKey(state.info?.commonDir ?? state.path)
      if (targetKey && storeKey !== targetKey) continue
      const next = payload.pins.refs[storeKey] ?? []
      const same =
        next.length === state.pinnedRefs.length &&
        next.every((item, index) => item === state.pinnedRefs[index])
      if (!same) {
        store.setState({ pinnedRefs: [...next] })
        if (state.refVisibility.auto) void store.getState().refresh('refs')
      }
    }
  },

  setRepoPinnedRefs: async (repoKey, refs) => {
    const key = normalizeRepoPinKey(repoKey)
    if (!key) return
    const list = normalizePinnedRefsList(refs)
    set((state) => {
      const nextRefs = { ...state.repoPins.refs }
      if (list.length === 0) delete nextRefs[key]
      else nextRefs[key] = list
      return { repoPins: { ...state.repoPins, refs: nextRefs } }
    })
    for (const store of Object.values(get().repoStores)) {
      const state = store.getState()
      const storeKey = normalizeRepoPinKey(state.info?.commonDir ?? state.path)
      if (storeKey !== key) continue
      const same =
        list.length === state.pinnedRefs.length &&
        list.every((item, index) => item === state.pinnedRefs[index])
      if (!same) {
        store.setState({ pinnedRefs: [...list] })
        if (state.refVisibility.auto) void store.getState().refresh('refs')
      }
    }
    pendingRepoPinSaves++
    const run = savingRepoPins.then(() => api.app.setPinnedRefs(key, list))
    savingRepoPins = run.then(
      () => undefined,
      () => undefined,
    )
    try {
      await run
    } catch {
      // Best-effort persistence; main-store sync will reconcile on next change.
    } finally {
      pendingRepoPinSaves--
    }
  },

  setRepoPinnedWorktrees: async (repoKey, worktrees) => {
    const key = normalizeRepoPinKey(repoKey)
    if (!key) return
    const list = normalizePinnedWorktreesList(worktrees)
    set((state) => {
      const nextWorktrees = { ...state.repoPins.worktrees }
      if (list.length === 0) delete nextWorktrees[key]
      else nextWorktrees[key] = list
      return { repoPins: { ...state.repoPins, worktrees: nextWorktrees } }
    })
    pendingRepoPinSaves++
    const run = savingRepoPins.then(() => api.app.setPinnedWorktrees(key, list))
    savingRepoPins = run.then(
      () => undefined,
      () => undefined,
    )
    try {
      await run
    } catch {
      // Best-effort persistence; main-store sync will reconcile on next change.
    } finally {
      pendingRepoPinSaves--
    }
  },

  setUpdateState: (updateState) => set({ updateState }),

  setGitStatus: (gitStatus) => {
    if (gitStatus.status === 'ok') skippedTabRestoreForMissingGit = false
    set((state) => {
      if (!state.info) return state
      return {
        info: {
          ...state.info,
          git: gitStatus.version,
          gitPath: gitStatus.path,
          gitStatus,
        },
      }
    })
  },

  recheckGit: async () => {
    const status = await api.app.recheckGit()
    get().setGitStatus(status)
    return status
  },

  bootstrap: async () => {
    const [info, settings, recentRepos, workspaces, favorites, profiles, launchPaths, openTabs, savedAgentSessions, runningChats, updateState, liveServersList, databaseAlerts, initialRepoPins, liveCliAgents] = await Promise.all([
      api.app.getInfo(),
      api.app.getSettings(),
      api.app.getRecentRepos(),
      api.app.getWorkspaces(),
      api.app.getFavorites(),
      api.app.listProfiles(),
      api.app.getLaunchPaths(),
      api.app.getOpenTabs().catch(() => null),
      api.app.getSavedAgentSessions().catch(() => [] as SavedAgentSession[]),
      api.chat.listRunning().catch(() => []),
      api.app.getUpdateState().catch((): UpdateState => ({ status: 'disabled', autoUpdate: true, receiveReleaseCandidates: false })),
      api.liveServer.status().catch(() => [] as LiveServerInfo[]),
      api.app.listDatabaseAlerts().catch(() => [] as DatabaseAlert[]),
      api.app.getRepoPins().catch(() => EMPTY_REPO_PINS),
      api.cliAgents?.listLive ? api.cliAgents.listLive().catch(() => []) : Promise.resolve([]),
    ])
    applyTheme(settings)
    agentSessionsBootstrapped = true
    const liveServers: Record<string, LiveServerInfo> = {}
    for (const server of liveServersList) liveServers[liveServerInstanceKey(server.repoPath, server.root)] = server
    const gitReady = info.gitStatus.status === 'ok'
    let repoPins = initialRepoPins
    if (gitReady) {
      const migrated = await migrateLegacyLocalStoragePins({
        resolveCommonDirs: (paths) => api.repo.commonDirs(paths),
        migrate: (incoming) => api.app.migrateRepoPins(incoming),
      }).catch(() => null)
      if (migrated) repoPins = migrated
    }
    set({ info, settings, recentRepos, workspaces, favorites, profiles, savedAgentSessions, updateState, liveServers, repoPins })
    useActivity.getState().syncProfile(profiles.current)
    useRunningChats.getState().hydrate(runningChats)
    await useNotifications.getState().hydrate()
    for (const alert of databaseAlerts) notifyDatabaseAlert(alert, { skipSystemNotification: true })
    void useBots.getState().hydrate()
    void useCliAgents.getState().hydrate()
    void usePrompts.getState().hydrate()
    if (gitReady && Object.keys(settings.repoAliases).length > 0) void get().ensureRepoCommonDirs()
    void api.app.confirmUpdateStartup().catch(() => undefined)
    notifyInitialUpdateState(updateState)

    // Repositories named on the command line win over the ones reopened from last time.
    const saved = savedOpenTabs(openTabs, profiles.current === DEFAULT_PROFILE.id)
    const fromLaunch = launchPaths.length > 0
    const targets = fromLaunch ? launchPaths : settings.reopenLastTabs ? saved.repoPaths : []
    const wantedActive = !fromLaunch && settings.reopenLastTabs ? saved.activeTab : null
    if (!gitReady) {
      skippedTabRestoreForMissingGit = targets.length > 0
      return
    }
    skippedTabRestoreForMissingGit = false
    if (targets.length === 0) {
      if (settings.startInLaunchpad) set({ tabs: [LAUNCHPAD_TAB], activeTabId: LAUNCHPAD_TAB.id })
    } else {
      let opened = 0
      let matchedActive: Tab | null = null
      for (const target of targets) {
        const tab = await get().openRepo(target, { activate: false })
        if (!tab) continue
        opened++
        if (
          wantedActive?.kind === 'repo' &&
          (samePath(target, wantedActive.repoPath) || (tab.kind === 'repo' && samePath(tab.repoPath, wantedActive.repoPath)))
        ) {
          matchedActive = tab
        }
      }
      if (opened === 0) {
        if (settings.startInLaunchpad) set({ tabs: [LAUNCHPAD_TAB], activeTabId: LAUNCHPAD_TAB.id })
      } else if (wantedActive?.kind === 'launchpad') {
        get().showLaunchpad()
      } else if (wantedActive?.kind === 'repo-management') {
        get().showRepoManagement()
      } else if (wantedActive?.kind === 'database') {
        get().showDatabase()
      } else {
        const repoTabs = get().tabs.filter((tab) => tab.kind === 'repo')
        const active = matchedActive && repoTabs.some((tab) => tab.id === matchedActive.id) ? matchedActive : repoTabs.at(-1)
        if (active) get().activateTab(active.id)
      }
    }
    // A link the system handed over before the interface listened is followed now; from now on each arrives as it comes.
    for (const link of await api.app.takeLinks().catch(() => [])) void followLink(link)
    // Adopt any CLI agent sessions already running in the main process before this window opened.
    for (const liveAgent of liveCliAgents) adoptCliAgentSession(liveAgent)
  },

  updateSettings: async (patch) => {
    // Applied at once, as an input bound to a setting has to show the key just typed in this render: one
    // that waits for the save is put back to its old value and then set from outside, and its caret jumps to the end.
    const previous = get().settings
    const optimistic = mergeSettings(previous, patch)
    applyTheme(optimistic)
    set({ settings: optimistic })
    syncConflictChecks(previous, optimistic, get().repoStores)
    if (patch.repoAliases !== undefined && Object.keys(optimistic.repoAliases).length > 0) {
      void get().ensureRepoCommonDirs()
    }
    pendingSettingsSaves++
    // Saved one at a time and in order, as each keystroke is a save of its own.
    const saved = savingSettings.then(() => api.app.updateSettings(patch))
    const queued = (savingSettings = saved.then(
      () => {},
      () => {},
    ))
    try {
      const settings = await saved
      // Only the last save's answer is taken: an earlier one would undo what was typed since.
      if (savingSettings !== queued) return true
      const current = get().settings
      applyTheme(settings)
      set({ settings })
      syncConflictChecks(current, settings, get().repoStores)
      return true
    } catch (error) {
      if (savingSettings === queued) {
        const current = get().settings
        applyTheme(previous)
        set({ settings: previous })
        syncConflictChecks(current, previous, get().repoStores)
      }
      toast('error', 'Could not save settings', errorMessage(error))
      return false
    } finally {
      pendingSettingsSaves--
    }
  },

  receiveSettings: (settings) => {
    if (pendingSettingsSaves > 0) return
    const previous = get().settings
    applyTheme(settings)
    set({ settings })
    syncConflictChecks(previous, settings, get().repoStores)
    if (Object.keys(settings.repoAliases).length > 0) void get().ensureRepoCommonDirs()
  },

  recordRepoCommonDir: (repoPath, commonDir) => {
    const key = normalizeRepoAliasKey(repoPath)
    const normalizedCommon = normalizeRepoAliasKey(commonDir)
    set((state) => (state.repoCommonDirs[key] === normalizedCommon ? state : { repoCommonDirs: { ...state.repoCommonDirs, [key]: normalizedCommon } }))
  },

  ensureRepoCommonDirs: async (paths) => {
    const state = get()
    const openKeys = new Set(
      state.tabs
        .filter((tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo')
        .map((tab) => normalizeRepoAliasKey(tab.repoPath)),
    )
    const missing = new Map<string, string>()
    for (const candidate of paths ?? knownRepoPaths(state)) {
      if (!candidate) continue
      const key = normalizeRepoAliasKey(candidate)
      if (openKeys.has(key) || state.repoCommonDirs[key] || pendingCommonDirKeys.has(key) || missing.has(key)) continue
      missing.set(key, candidate)
    }
    if (missing.size === 0) return
    for (const key of missing.keys()) pendingCommonDirKeys.add(key)
    try {
      const resolved = await api.repo.commonDirs([...missing.values()])
      set((current) => {
        let next: Record<string, string> | null = null
        for (const [repoPath, commonDir] of Object.entries(resolved)) {
          if (!commonDir) continue
          const key = normalizeRepoAliasKey(repoPath)
          const normalizedCommon = normalizeRepoAliasKey(commonDir)
          if ((next ?? current.repoCommonDirs)[key] === normalizedCommon) continue
          if (!next) next = { ...current.repoCommonDirs }
          next[key] = normalizedCommon
        }
        return next ? { repoCommonDirs: next } : current
      })
    } catch {
      // Alias common-dir lookup is best effort; direct path fallbacks still apply.
    } finally {
      for (const key of missing.keys()) pendingCommonDirKeys.delete(key)
    }
  },

  openRepo: async (target, options = {}) => {
    const gitStatus = get().info?.gitStatus
    if (gitStatus && gitStatus.status !== 'ok') {
      reportGitUnavailable(gitStatus, 'open a repository')
      return null
    }
    let info: RepoInfo | null
    try {
      info = await api.repo.inspect(target)
      if (!info) {
        toast('error', 'Not a Git repository', `"${target}" is not inside a Git repository.`)
        return null
      }
    } catch (error) {
      if (error instanceof ApiError && error.kind === 'GitNotFoundError') {
        reportError(error, 'Opening the repository')
      } else {
        toast('error', 'Could not open the repository', errorMessage(error))
      }
      return null
    }

    const repoPath = info.path
    const commonDir = info.commonDir
    const name = info.name
    const worktree = info.isLinkedWorktree ? baseName(repoPath) : undefined

    const state = get()
    if (
      options.replaceRepoPath &&
      !state.tabs.some((tab) => tab.kind === 'repo' && samePath(tab.repoPath, options.replaceRepoPath!))
    ) {
      return null
    }
    const existing = state.tabs.find((tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo' && samePath(tab.repoPath, repoPath))
    if (existing) {
      const shouldActivate =
        options.activate !== false &&
        (options.onlyActivateIfTabId === undefined || state.activeTabId === options.onlyActivateIfTabId)
      if (shouldActivate) set({ activeTabId: existing.id })
      const existingStore = get().repoStores[existing.repoPath]
      if (existingStore) adoptWorktreeTerminals(existingStore)
      return existing
    }

    const tab: Tab = { id: `repo:${repoPath}`, kind: 'repo', repoPath, commonDir, name, ...(worktree ? { worktree } : {}) }
    const cached = state.repoStores[repoPath]
    const store =
      cached ??
      createRepoStore(repoPath, () => get().settings, info, {
        getPinnedRefs: (repoKey) => get().repoPins.refs[normalizeRepoPinKey(repoKey)] ?? [],
        setPinnedRefs: (repoKey, refs) => void get().setRepoPinnedRefs(repoKey, refs),
      })
    set((current) => {
      // Worktrees of an already-open repository switch that tab in place instead of opening another tab.
      const sameRepo = current.tabs.find((item) => item.kind === 'repo' && samePath(item.commonDir, commonDir))
      const tabs = sameRepo ? current.tabs.map((item) => (item === sameRepo ? tab : item)) : [...current.tabs, tab]
      const shouldActivate =
        options.activate !== false &&
        (options.onlyActivateIfTabId === undefined || current.activeTabId === options.onlyActivateIfTabId)
      const activeTabId = shouldActivate
        ? tab.id
        : sameRepo && current.activeTabId === sameRepo.id
          ? tab.id
          : current.activeTabId
      const normalizedCommon = normalizeRepoAliasKey(commonDir)
      const nextCommonDirs = { ...current.repoCommonDirs, [normalizeRepoAliasKey(repoPath)]: normalizedCommon }
      if (info.mainWorktreePath) nextCommonDirs[normalizeRepoAliasKey(info.mainWorktreePath)] = normalizedCommon
      return {
        tabs,
        activeTabId,
        repoStores: { ...current.repoStores, [repoPath]: store },
        repoCommonDirs: nextCommonDirs,
      }
    })
    adoptWorktreeTerminals(store)
    void api.repo.watch(repoPath)
    void api.app.addRecentRepo(info.mainWorktreePath ?? repoPath).then(() => get().refreshRecents())
    if (cached) void store.getState().refresh('refs')
    else void store.getState().init()
    return tab
  },

  openWorkspace: async (workspace) => {
    const gitStatus = get().info?.gitStatus
    if (gitStatus && gitStatus.status !== 'ok') {
      reportGitUnavailable(gitStatus, 'open this workspace')
      return
    }
    for (const repoPath of workspace.repoPaths) {
      await get().openRepo(repoPath, { activate: false })
    }
    const last = get().tabs.filter((tab) => tab.kind === 'repo').at(-1)
    if (last) get().activateTab(last.id)
  },

  receiveSavedAgentSessions: (sessions) => {
    writtenSavedSessions = JSON.stringify(sessions)
    set({ savedAgentSessions: sessions })
  },

  dismissSavedAgentSession: (id) => {
    set((state) => ({ savedAgentSessions: state.savedAgentSessions.filter((session) => session.id !== id) }))
    syncSavedAgentSessions()
  },

  dismissSavedAgentSessionsForClosedTab: (tabId, cliAgentId, legacyIdentity) => {
    const trimmedAgentId = cliAgentId?.trim() || undefined
    set((state) => {
      const next = state.savedAgentSessions.filter((session) => {
        if (session.id === tabId) return false
        if (trimmedAgentId && session.cliAgentId === trimmedAgentId) return false
        if (
          !session.cliAgentId &&
          legacyIdentity &&
          sameSessionPath(session.cwd, legacyIdentity.cwd) &&
          session.agentId === legacyIdentity.agentId &&
          session.sessionId === legacyIdentity.sessionId
        ) {
          return false
        }
        return true
      })
      return next.length === state.savedAgentSessions.length ? state : { savedAgentSessions: next }
    })
  },

  renameSavedAgentSession: (id, sessionName) => {
    const trimmed = sessionName.trim()
    set((state) => ({
      savedAgentSessions: state.savedAgentSessions.map((session) => {
        if (session.id !== id) return session
        const { sessionName: _prev, ...rest } = session
        return trimmed ? { ...rest, sessionName: trimmed } : rest
      }),
    }))
    syncSavedAgentSessions()
  },

  dismissSavedAgentSessionsForCwd: (cwd) => {
    set((state) => ({ savedAgentSessions: state.savedAgentSessions.filter((session) => !sameSessionPath(session.cwd, cwd)) }))
    syncSavedAgentSessions()
  },

  preserveSavedAgentSessions: (sessions) => {
    if (sessions.length === 0) return
    set((state) => ({ savedAgentSessions: mergeSavedAgentSessions(state.savedAgentSessions, sessions) }))
    syncSavedAgentSessions()
  },

  closeTab: (id) => {
    const { tabs } = get()
    const index = tabs.findIndex((tab) => tab.id === id)
    if (index < 0) return
    const closing = tabs[index]
    const remaining = tabs.filter((tab) => tab.id !== id)
    const activeId = get().activeTabId === id ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null) : get().activeTabId
    set({ tabs: remaining, activeTabId: activeId })

    if (closing.kind === 'database') {
      void useDatabase.getState().disconnectAll()
    } else if (closing.kind === 'repo') {
      const stillOpen = remaining.some((tab) => tab.kind === 'repo' && samePath(tab.commonDir, closing.commonDir))
      if (!stillOpen) {
        const repoStores = { ...get().repoStores }
        const pausedFromClosed: SavedAgentSession[] = []
        for (const [storePath, store] of Object.entries(repoStores)) {
          const storeCommon = store.getState().info?.commonDir
          if (samePath(storePath, closing.repoPath) || (storeCommon && samePath(storeCommon, closing.commonDir))) {
            void api.repo.unwatch(storePath)
            void api.liveServer.stop(storePath).catch(() => undefined)
            // Keep resumable sessions paused for when the repository is opened again.
            pausedFromClosed.push(...liveSessionsOf(storePath, store))
            // Its shells must not outlive the repository's view.
            closeTerminals(store)
            delete repoStores[storePath]
          }
        }
        set((state) => ({
          repoStores,
          ...(pausedFromClosed.length > 0
            ? { savedAgentSessions: mergeSavedAgentSessions(state.savedAgentSessions, pausedFromClosed) }
            : {}),
        }))
        syncSavedAgentSessions()
      }
    }
  },

  closeAllRepoTabs: () => {
    const repoTabs = get().tabs.filter((tab) => tab.kind === 'repo')
    for (const tab of repoTabs) get().closeTab(tab.id)
  },

  forgetRepoStore: (repoPath) => {
    const current = get()
    const repoStores = { ...current.repoStores }
    const activeTab = current.tabs.find((tab) => tab.id === current.activeTabId)
    const activeRepoPath = activeTab?.kind === 'repo' ? activeTab.repoPath : null
    const surviving = Object.entries(repoStores)
      .filter(([candidatePath]) => !samePath(candidatePath, repoPath))
      .map(([candidatePath, candidateStore]) => {
        const info = candidateStore.getState().info
        return {
          path: candidatePath,
          commonDir: info?.commonDir,
          isLinkedWorktree: info?.isLinkedWorktree,
          store: candidateStore,
        }
      })

    let changed = false
    const pausedForeign: SavedAgentSession[] = []
    for (const [storePath, store] of Object.entries(repoStores)) {
      if (!samePath(storePath, repoPath)) continue
      const storeState = store.getState()
      const sourceCommonDir = storeState.info?.commonDir
      const foreignTerminals = storeState.terminals.filter((tab) => !isWorktreeTerminal(tab, repoPath, storeState.worktrees))
      for (const tab of foreignTerminals) {
        const effectiveCwd = tab.cwd ?? storePath
        const targetStore = pickSurvivingRepoStore(surviving, { effectiveCwd, sourceCommonDir, activeRepoPath })
        if (targetStore) moveTerminal(store, targetStore, tab.id)
      }
      pausedForeign.push(
        ...liveSessionsOf(storePath, store).filter(
          (session) => !isWorktreeTerminal({ cwd: session.cwd, agent: { name: session.agentName, task: session.task } }, repoPath, storeState.worktrees),
        ),
      )
      void api.repo.unwatch(storePath)
      void api.liveServer.stop(storePath).catch(() => undefined)
      closeTerminals(store)
      delete repoStores[storePath]
      changed = true
    }
    if (!changed) void api.liveServer.stop(repoPath).catch(() => undefined)
    const hadSaved = current.savedAgentSessions.some((session) => sameSessionPath(session.cwd, repoPath))
    if (changed || hadSaved || pausedForeign.length > 0) {
      set((state) => {
        const remaining = state.savedAgentSessions.filter((session) => !sameSessionPath(session.cwd, repoPath))
        return {
          ...(changed ? { repoStores } : {}),
          ...(hadSaved || pausedForeign.length > 0
            ? { savedAgentSessions: pausedForeign.length > 0 ? mergeSavedAgentSessions(remaining, pausedForeign) : remaining }
            : {}),
        }
      })
      syncSavedAgentSessions()
    }
  },

  activateTab: (id) => set({ activeTabId: id }),

  showLaunchpad: () =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === LAUNCHPAD_TAB.id) ? state.tabs : [...state.tabs, LAUNCHPAD_TAB],
      activeTabId: LAUNCHPAD_TAB.id,
    })),

  showRepoManagement: () =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === REPO_MANAGEMENT_TAB.id) ? state.tabs : [...state.tabs, REPO_MANAGEMENT_TAB],
      activeTabId: REPO_MANAGEMENT_TAB.id,
    })),

  showDatabase: () =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === DATABASE_TAB.id) ? state.tabs : [...state.tabs, DATABASE_TAB],
      activeTabId: DATABASE_TAB.id,
    })),

  showPreferences: (section = 'general', repoPath, subTab) =>
    set((state) => {
      const activeRepoTab = state.tabs.find((tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo' && tab.id === state.activeTabId)
      return {
        tabs: state.tabs.some((tab) => tab.id === PREFERENCES_TAB.id) ? state.tabs : [...state.tabs, PREFERENCES_TAB],
        activeTabId: PREFERENCES_TAB.id,
        preferencesSection: section,
        preferencesSubTab: subTab ?? null,
        preferencesRepoPath: repoPath ?? activeRepoTab?.repoPath ?? state.preferencesRepoPath,
      }
    }),

  noteGitHubHosts: (hosts) => {
    setGitHubHosts(hosts)
    // Kept in the state too, so that what depends on it is drawn again.
    set({ githubHosts: [...hosts] })
  },

  noteJiraAccountChanged: () => {
    invalidateTracker('jira')
    set((state) => ({ jiraRevision: state.jiraRevision + 1 }))
  },

  refreshProfiles: async () => {
    try {
      const profiles = await api.app.listProfiles()
      const previousProfileId = get().profiles.current
      set(() => ({
        profiles,
        ...(profiles.current !== previousProfileId ? { activityRepoPath: null } : {}),
      }))
      useActivity.getState().syncProfile(profiles.current)
    } catch (error) {
      toast('error', 'Could not read the profiles', errorMessage(error))
    }
  },

  showActivity: () =>
    set((state) => {
      const active = state.tabs.find((tab) => tab.id === state.activeTabId)
      const hasActivityTab = state.tabs.some((tab) => tab.id === ACTIVITY_TAB.id)
      return {
        tabs: hasActivityTab ? state.tabs : [...state.tabs, ACTIVITY_TAB],
        activeTabId: ACTIVITY_TAB.id,
        ...(!hasActivityTab && !state.activityRepoPath && active?.kind === 'repo'
          ? { activityRepoPath: active.repoPath }
          : {}),
      }
    }),

  showJobs: () =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === JOBS_TAB.id) ? state.tabs : [...state.tabs, JOBS_TAB],
      activeTabId: JOBS_TAB.id,
    })),

  showBotsDashboard: () =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === BOTS_DASHBOARD_TAB.id)
        ? state.tabs
        : [...state.tabs, BOTS_DASHBOARD_TAB],
      activeTabId: BOTS_DASHBOARD_TAB.id,
    })),

  showCliSessions: (agentId) => {
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === CLI_SESSIONS_TAB.id) ? state.tabs : [...state.tabs, CLI_SESSIONS_TAB],
      activeTabId: CLI_SESSIONS_TAB.id,
    }))
    if (agentId) {
      void useCliAgents.getState().selectAgent(agentId)
    }
  },

  showWorkflows: () =>
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === WORKFLOWS_TAB.id) ? state.tabs : [...state.tabs, WORKFLOWS_TAB],
      activeTabId: WORKFLOWS_TAB.id,
    })),

  showNotifications: (notificationId) => {
    set((state) => ({
      tabs: state.tabs.some((tab) => tab.id === NOTIFICATIONS_TAB.id)
        ? state.tabs
        : [...state.tabs, NOTIFICATIONS_TAB],
      activeTabId: NOTIFICATIONS_TAB.id,
    }))
    void useNotifications.getState().openNotificationTarget(notificationId)
  },

  setActivityRepoPath: (activityRepoPath) => set({ activityRepoPath }),

  goHome: () => set({ activeTabId: null }),

  refreshRecents: async () => {
    try {
      set({ recentRepos: await api.app.getRecentRepos() })
      if (Object.keys(get().settings.repoAliases).length > 0) void get().ensureRepoCommonDirs()
    } catch {
      // Recents are a convenience; ignore failures.
    }
  },

  toggleFavorite: async (repo) => {
    try {
      const favorite = !get().favorites.some((item) => item.path === repo.path)
      set({ favorites: await api.app.setFavorite(repo, favorite) })
      if (Object.keys(get().settings.repoAliases).length > 0) void get().ensureRepoCommonDirs()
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
      if (Object.keys(get().settings.repoAliases).length > 0) void get().ensureRepoCommonDirs()
    } catch {
      // Workspaces are a convenience; ignore failures.
    }
  },

  repoChanged: (repoPath, reason) => {
    const stores = get().repoStores
    const store = stores[repoPath] ?? Object.entries(stores).find(([key]) => samePath(key, repoPath))?.[1]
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

/** Runs once per window, even when React StrictMode mounts twice in development. */
let bootPromise: Promise<void> | null = null

/** The launch sequence; call once when the window opens. */
export function bootstrapApp(): Promise<void> {
  if (bootPromise) return bootPromise
  bootPromise = (async () => {
    await useApp.getState().bootstrap()
    // Written down by the main process at once, so that they survive however the app comes to an end:
    // local storage reaches the disk only some time later, and not at all when the app is killed.
    let written = ''
    let lastActive: SavedActiveTab | null = null
    const persist = () => {
      if (skippedTabRestoreForMissingGit && useApp.getState().info?.gitStatus.status !== 'ok') return
      const { tabs, activeTabId } = useApp.getState()
      const snapshot = snapshotOpenTabs(tabs, activeTabId, lastActive)
      lastActive = snapshot.activeTab
      const text = JSON.stringify(snapshot)
      if (text === written) return
      written = text
      api.app.setOpenTabs(snapshot).catch(() => {
        // Tried again on the next change.
        written = ''
      })
    }
    // What opening the app opened counts as open too: it was open before anything listened for a change.
    persist()
    syncSavedAgentSessions()
    useApp.subscribe((state, previous) => {
      if (state.tabs !== previous.tabs || state.activeTabId !== previous.activeTabId) persist()
    })
  })()
  return bootPromise
}
